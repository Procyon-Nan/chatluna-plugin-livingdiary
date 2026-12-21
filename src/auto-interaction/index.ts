import type { Bot } from '@satorijs/core'
import type { Context } from 'cordis'
import type { QzoneUpdate } from 'qzone-sdk'
import type { Config } from '../config.js'
import { CookieAcquireError } from '../qzone/cookie-source.js'
import type { QzoneService } from '../qzone/service.js'
import type { RuntimeReports } from '../status.js'
import { InteractionReport } from './report.js'
import { interactionHandler } from './runtime.js'

export function registerAutoInteraction(ctx: Context, config: Config, qzone: QzoneService, reports: RuntimeReports) {
    const report = new InteractionReport()
    ctx.effect(() => {
        reports.interaction = report
        return () => { reports.interaction = null }
    })

    const types: QzoneUpdate['type'][] = []
    if (config.enableFriendPostComment || config.enableFriendPostLike) types.push('friend-post')
    if (config.enableCommentReply) types.push('post-comment', 'comment-reply')
    if (!types.length) return

    const allow = config.enableInteractionWhitelist ? new Set<string>() : null
    if (allow) {
        let invalid = 0
        for (const entry of config.interactionAllowUserIds) {
            const id = entry.trim()
            if (/^\d+$/u.test(id)) allow.add(id)
            else invalid++
        }
        if (invalid) ctx.logger.warn(`空间互动：已忽略 ${invalid} 个无效 QQ 号`)
    }
    const missing: string[] = []
    if (!config.personaPresetId.trim()) missing.push('人设预设')
    if (!config.subModel.trim()) missing.push('互动模型')
    if (allow && !allow.size) missing.push('互动白名单')
    if (missing.length) {
        report.status = `配置不完整，请配置${missing.join('、')}`
        return
    }

    const controller = new AbortController()
    const { signal } = controller
    const onUpdate = interactionHandler(ctx, config, qzone, allow, report, signal)
    let task: Promise<void> | undefined
    let retry: ReturnType<typeof setTimeout> | undefined

    function start(changed?: Bot) {
        if (task || signal.aborted) return
        const { bot } = qzone.status()
        if (changed && bot && (changed.selfId !== bot.selfId || changed.platform !== bot.platform)) return
        clearTimeout(retry)
        if (!bot) {
            report.status = '等待机器人上线'
            return
        }
        report.status = '监听中'
        task = qzone.watchUpdates({
            types, signal, onUpdate,
            onError(error) {
                report.fail(`读取更新失败（${error.code}）`)
                ctx.logger.warn('空间互动：读取更新失败（%s），下次检查时重试', error.code)
            }
        }).catch(error => {
            if (signal.aborted) return
            // 初次取票失败时 SDK 尚未启动，后续读取重试由 SDK 负责。
            if (error instanceof CookieAcquireError) {
                report.status = '等待重新获取登录态'
                report.fail('获取登录态失败')
                ctx.logger.warn('空间互动：获取登录态失败，5 分钟后重试')
                retry = setTimeout(start, 5 * 60_000)
                return
            }
            report.status = '监听失败'
            report.fail(`监听失败（${error.name}）`)
            ctx.logger.warn('空间互动：监听失败（%s），机器人重新上线或插件重载后重试', error.name)
        }).finally(() => { task = undefined })
    }
    ctx.on('bot-status-updated', start)
    ctx.effect(() => {
        start()
        return async () => {
            controller.abort()
            clearTimeout(retry)
            await task
        }
    })
}
