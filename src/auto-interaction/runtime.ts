import { ModelError } from '@chatluna/ai'
import type { Context } from 'cordis'
import { QzoneError, type MutationOutcome, type QzoneUpdate } from 'qzone-sdk'
import type { Config } from '../config.js'
import { renderPersona } from '../persona.js'
import { QzoneWriteAuthError } from '../qzone/manager.js'
import type { QzoneService } from '../qzone/service.js'
import { decideInteraction } from './agent.js'
import type { InteractionAction } from './decision.js'
import type { InteractionPromptInput } from './prompt.js'
import type { InteractionReport } from './report.js'

function targetOf(update: QzoneUpdate, botId: string): InteractionPromptInput['target'] | undefined {
    const ownPost = update.post.authorId === botId
    if (update.type === 'friend-post') return ownPost ? undefined : { kind: 'friend-post' }
    const { comment } = update
    if (comment.author.id === botId) return
    if (ownPost) return { kind: 'self-comment', comment }
    if (update.type === 'comment-reply' && comment.threadRoot?.authorId === botId) {
        return { kind: 'friend-thread-reply', comment }
    }
}

function allowedActions(update: QzoneUpdate, config: Config): InteractionAction[] {
    if (update.type !== 'friend-post') return ['skip', 'publish']
    const actions: InteractionAction[] = ['skip']
    if (config.enableFriendPostComment) actions.push('publish')
    if (config.enableFriendPostLike && !update.post.liked) {
        actions.push('like')
        if (config.enableFriendPostComment) actions.push('like_and_publish')
    }
    return actions
}

const labels = { like: '点赞', comment: '评论', reply: '回复' }

export function interactionHandler(
    ctx: Context, config: Config, qzone: QzoneService, allow: ReadonlySet<string> | null,
    report: InteractionReport, signal: AbortSignal
) {
    const presetId = config.personaPresetId.trim()
    const model = config.subModel.trim()

    function fail(reason: string) {
        if (signal.aborted) return
        report.fail(reason)
        ctx.logger.warn(`空间互动：${reason}`)
    }

    async function send(kind: keyof typeof labels, write: () => Promise<{ outcome: MutationOutcome }>) {
        if (signal.aborted) return
        const label = labels[kind]
        report.writes[kind]++
        try {
            const { outcome } = await write()
            if (outcome === 'already-applied') {
                report.alreadyLiked++
                return
            }
            report[outcome]++
            if (outcome === 'unknown') ctx.logger.warn(`空间互动：${label}结果未知，需人工核对`)
            else if (outcome === 'accepted') ctx.logger.info(`空间互动：${label}已受理，结果待核实`)
            else if (outcome === 'verified') ctx.logger.info(`空间互动：${label}已确认`)
        } catch (error) {
            if (error instanceof QzoneWriteAuthError) return fail(error.message)
            fail(error instanceof QzoneError ? `${label}失败（${error.code}）` : `${label}失败`)
        }
    }

    return async (update: QzoneUpdate, botId: string) => {
        const { post } = update
        const target = targetOf(update, botId)
        if (!target) return
        if (allow && post.authorId !== botId && !allow.has(post.authorId)) return
        if (allow && target.comment && !allow.has(target.comment.author.id)) return
        const actions = allowedActions(update, config)
        if (actions.length === 1) return

        // 单条事件的业务错误由插件处理，避免 SDK 因回调抛错结束整个监听。
        let stage = '读取空间人设'
        try {
            const preset = ctx.presets.get(presetId)
            if (!preset || preset.status === 'error') return fail('空间预设不可用')
            const persona = await renderPersona(ctx, preset, new Date())
            if (!persona) return fail('空间预设缺少人设')
            signal.throwIfAborted()
            stage = '模型决策'
            const decision = await decideInteraction(ctx, {
                detail: post, target, actions, persona, assistantLabel: preset.name, model, debug: config.debug
            }, signal)
            if (decision.action === 'skip') {
                report.skipped++
                return
            }
            if (decision.action === 'like' || decision.action === 'like_and_publish') {
                await send('like', () => qzone.like({ post, signal }))
            }
            if (decision.action === 'like') return
            const request = { post, content: decision.content, signal }
            if (target.kind === 'friend-post') await send('comment', () => qzone.comment(request))
            else await send('reply', () => qzone.reply({ ...request, comment: target.comment }))
        } catch (error) {
            const code = error instanceof ModelError ? `（${error.failure.code}）` : ''
            fail(`${stage}失败${code}，已跳过本条互动`)
        }
    }
}
