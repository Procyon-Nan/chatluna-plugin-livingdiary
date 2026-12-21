import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from 'cordis'
import AI from '@chatluna/ai-runtime'
import * as verbs from '@chatluna/ai-runtime/ops'
import ChatLuna from '@chatluna/core'
import Prompt from '@chatluna/prompt'
import { chatKind } from '@chatluna/preset'
import { characterKind } from '@chatluna/character'
import { renderPersona } from '../lib/persona.js'
import { Config } from '../lib/config.js'
import { CookieAcquireError } from '../lib/qzone/cookie-source.js'
import { registerAutoInteraction } from '../lib/auto-interaction/index.js'

test('无 LivingMemory 或未保存卡片时渲染完整预设，保留变量、风格与示例', async t => {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await ctx.plugin(Prompt)
    ctx.prompt.variable({ name: 'display', mutable: false }, ({ env }) => env.botName)
    const kinds = { chat: chatKind, character: characterKind }
    ctx.provide('presets', { blocks: preset => kinds[preset.kind].blocks(preset.id, preset.data) })
    const render = (kind, data) => renderPersona(ctx, { id: 'p', name: '人设 A', kind: kind.id, data })
    const blocks = [{ id: 'p', content: '人设：{display}', enabled: true, zone: 'system', role: 'system' }]
    assert.equal(await render(chatKind, { blocks }), '人设：人设 A')
    ctx.provide('livingmemory', { presetPersona: { getCard: async () => undefined } })
    const data = { persona: '人设：{display}', style: '悠闲', example: '你好。', context: '当前群聊' }
    const persona = await render(characterKind, data)
    assert.match(persona, /人设：人设 A[\s\S]*悠闲[\s\S]*你好。/)
    assert.doesNotMatch(persona, /当前群聊/)
})

test('初次取票失败后延迟重试，其他账号上线不触发重试，卸载后停止', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    const config = Config({ personaPresetId: 'space', subModel: '@small', enableInteractionWhitelist: false })
    const bot = { platform: 'onebot', selfId: '100' }
    const watchUpdates = t.mock.fn(async () => { throw new CookieAcquireError('暂时无法取票') })
    const plugin = await ctx.plugin(scope => {
        registerAutoInteraction(scope, config, { status: () => ({ bot }), watchUpdates }, {})
    })
    ctx.emit('bot-status-updated', { ...bot, selfId: '200' })
    assert.equal(watchUpdates.mock.callCount(), 1)
    t.mock.timers.tick(300_000)
    assert.equal(watchUpdates.mock.callCount(), 2)
    await new Promise(resolve => setImmediate(resolve))
    await plugin.dispose()
    t.mock.timers.tick(300_000)
    assert.equal(watchUpdates.mock.callCount(), 2)
})

test('使用预设的人设卡片对名单内的好友做一次决定，点赞失败后仍能评论', async t => {
    const start = Date.UTC(2026, 10, 10, 12)
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await ctx.plugin(ChatLuna)
    await ctx.plugin(AI)
    await ctx.plugin(verbs)
    await ctx.plugin(Prompt)
    ctx.provide('presets', {
        get: id => id === 'space' ? { id, name: '观星者', kind: 'chat', status: 'ok' } : undefined,
        blocks: assert.fail
    })

    const requests = []
    ctx.ai.provide('local', { id: 'local', chat: id => ({
        id, spec: 'v1', modality: 'chat', provider: 'local', caps: () => ({}),
        async *stream({ params }) {
            requests.push({ id, params })
            const toolName = 'submit_qzone_interaction', input = { action: 'like_and_publish', content: '今晚一起看星星！' }
            yield { type: 'start', warnings: [] }
            yield { type: 'block-start', index: 0, kind: 'tool-call' }
            yield { type: 'tool-input', index: 0, toolCallId: '1', toolName, delta: JSON.stringify(input) }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', toolCallId: '1', toolName, input } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
        }
    }) })
    const post = (id, authorId, at) => ({
        key: id, id, authorId, author: { id: authorId, nickname: '好友' }, content: id, createdAt: new Date(at).toISOString(),
        comments: [], commentsComplete: true, media: [], likeCount: 0, commentCount: 0, liked: false
    })
    const writes = []
    let watch
    const qzone = {
        status: () => ({ bot: { selfId: '100' }, client: { accountId: '100' } }),
        async watchUpdates(options) {
            watch = options
            await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
        },
        async like({ post }) { writes.push([post.id, 'like']); throw new Error('failed') },
        async comment({ post, content }) { writes.push([post.id, content]); return { outcome: 'accepted' } }
    }
    const reports = { digest: null, interaction: null }
    const config = Config({
        interactionAllowUserIds: ['200'], personaPresetId: 'space',
        mainModel: 'local:diary', subModel: 'local:social', enableFriendPostComment: true,
        interactionMonitorPostLimit: 0, enableFriendPostLike: true
    })
    const plugin = await ctx.plugin({
        inject: ['ai', 'chatluna', 'prompt', 'presets'],
        apply: scope => registerAutoInteraction(scope, config, qzone, reports)
    })
    assert.deepEqual(watch.types, ['friend-post'])
    ctx.provide('livingmemory', { presetPersona: {
        async getCard(id) {
            assert.equal(id, 'space')
            return { card: '我喜欢夜空。' }
        }
    } })
    for (const item of [post('名单外', '300', start), post('今晚看星星', '200', start)]) {
        await watch.onUpdate({ type: 'friend-post', post: item }, '100')
    }
    assert.deepEqual(writes, [['今晚看星星', 'like'], ['今晚看星星', '今晚一起看星星！']])
    assert.equal(reports.interaction.errors, 1)
    assert.equal(reports.interaction.accepted, 1)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].id, 'social')
    assert.match(requests[0].params.system, /我喜欢夜空/)
    await plugin.dispose()
    assert.equal(watch.signal.aborted, true)
    assert.equal(reports.interaction, null)
})
