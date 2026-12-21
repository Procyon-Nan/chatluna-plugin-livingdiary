import assert from 'node:assert/strict'
import test from 'node:test'
import { QzoneClient } from 'qzone-sdk'
import { Config } from '../lib/config.js'
import { QzoneManager } from '../lib/qzone/manager.js'
import { InteractionReport } from '../lib/auto-interaction/report.js'
import { interactionHandler } from '../lib/auto-interaction/runtime.js'

const logger = { info() {}, warn() {}, error() {} }
const settle = () => new Promise(resolve => setImmediate(resolve))
const config = Config({ personaPresetId: 'p', subModel: '@small', enableFriendPostLike: true })
function context(chat) {
    return {
        logger, get: () => undefined, chatluna: { chat }, prompt: { environmentOf: async () => ({}) },
        presets: { get: () => ({ id: 'p', name: '猫' }), blocks: () => [{ zone: 'system', content: '爱看星星' }] }
    }
}
function decision(action) {
    const toolCalls = [{ toolName: 'submit_qzone_interaction', input: { action, content: '好呀' } }]
    return { toolCalls, finish: { kind: 'tool-calls' } }
}

test('SDK 只为相册新批次首次点赞，后续只处理普通说说的本人评论与所属线程', async t => {
    const time = 1_790_000_000
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time * 1000 })
    const old = { fid: 'old', hostuin: '200', time }
    const album = (subid, liked) => ({
        comm: { appid: 4, time: time + 1, curkey: 'batch-' + subid },
        id: { cellid: 'album', subid }, userinfo: { user: { uin: 200 } },
        operation: { busi_param: { 1: 'photo', 20: 'album' } }, liked
    })
    const notice = (id, owner, root, appid = 311) => ({
        comm: { feedskey: id, time: time + 2, reply: root ? 6 : 5 },
        id: { cellid: 'root' }, userinfo: { user: { uin: 200 } },
        original: {
            cell_comm: { appid }, cell_id: { cellid: id }, cell_userinfo: { user: { uin: owner } },
            cell_comment: { main_comment: { user: { uin: root } } }
        }
    })
    const html = data => new Response('<script>window.shine0callback=function(){return "ab"};var FrontPage={data:' +
        JSON.stringify(data) + '};</script>')
    const likes = [], replies = [], decisions = [], endpoints = []
    let updated = false
    const qzone = new QzoneManager({
        logger, acquire: async () => ({ accountId: '100', cookies: 'p_skey=test' }),
        rebind: { minIntervalSeconds: 0, maxConsecutiveFailures: 1, backoffSeconds: 0, maxBackoffSeconds: 0 },
        createClient: session => new QzoneClient({ session, async fetch(url, init) {
            const name = url.pathname.split('/').at(-1)
            endpoints.push(name)
            switch (name) {
                case 'index': return html({ feedpage: { vFeeds: updated ? [album('a', false), album('b', true), old] : [old] } })
                case 'mfeeds_get_count': return Response.json({ data: { active_cnt: 2, passive_cnt: 4 } })
                case 'get_feeds': {
                    const baseline = { comm: { feedskey: 'before', time, reply: 4 } }
                    const vFeeds = updated ? [notice('album', 100, null, 4), notice('own', 100),
                        notice('friend', 200, 100), notice('other', 200, 300), baseline] : [baseline]
                    return Response.json({ data: { vFeeds } })
                }
                case 'profile': return html([null, { data: { vFeeds: [] } }])
                case 'photo': return Response.json({ data: album('a', likes.length > 0) })
                case 'internal_dolike_app':
                    likes.push(init.body.get('curkey'))
                    return Response.json({ code: 0 })
                case 'emotion_cgi_msgdetail_v6': {
                    const tid = url.searchParams.get('tid')
                    const root = { tid: 'root', uin: tid === 'friend' ? 100 : 300,
                        list_3: [{ tid: 'child', uin: 200, time: time + 2 }] }
                    return Response.json({ tid, uin: tid === 'own' ? 100 : 200, commentlist: [
                        tid === 'own' ? { tid: 'root', uin: 200, time: time + 2 } : root
                    ] })
                }
                default: throw new Error(name)
            }
        } })
    })
    const controller = new AbortController()
    const report = new InteractionReport()
    const ctx = context(async ({ toolSpecs }) => {
        const choices = toolSpecs[0].parameters.properties.action.enum
        decisions.push(choices)
        return decision(choices.includes('like') ? 'like' : 'publish')
    })
    const writes = {
        like: input => qzone.like(input),
        async reply({ post, comment }) { replies.push([post.id, comment.id]); return { outcome: 'accepted' } }
    }
    const onUpdate = interactionHandler(ctx, config, writes, new Set(['200']), report, controller.signal)
    const watching = qzone.watchUpdates({
        types: ['friend-post', 'post-comment', 'comment-reply'], signal: controller.signal, onUpdate, onError: assert.fail
    })
    t.after(async () => { controller.abort(); await watching; await qzone.close() })
    await settle()
    assert.deepEqual(endpoints, ['index', 'get_feeds'])
    updated = true
    for (let i = 0; i < 2; i++) { t.mock.timers.tick(300_000); await settle() }
    assert.deepEqual(likes, ['batch-a'])
    assert.deepEqual(replies, [['own', 'root'], ['friend', 'child']])
    assert.deepEqual(decisions, [['skip', 'like'], ['skip', 'publish'], ['skip', 'publish']])
    assert.equal(endpoints.includes('cgi_pcomment_xml_v2'), false)
    assert.equal(report.verified, 1)
    assert.equal(report.errors, 0)
})

test('模型失败不影响下一条，停用时取消决策且不发出新的写请求', async () => {
    const controller = new AbortController()
    const report = new InteractionReport()
    const writes = []
    let modelCalls = 0
    const ctx = context(() => {
        if (++modelCalls === 1) throw new Error('model unavailable')
        if (modelCalls === 2) return Promise.resolve(decision('like'))
        let finish
        const run = new Promise(resolve => { finish = resolve })
        run.abort = () => finish(decision('like'))
        return run
    })
    const qzone = { async like({ post }) { writes.push(post.id); return { outcome: 'unknown' } } }
    const handle = interactionHandler(ctx, config, qzone, null, report, controller.signal)
    const event = id => ({ type: 'friend-post', post: { id, authorId: '200', author: { id: '200', nickname: '好友' },
        content: '晴天', media: [], comments: [], liked: false } })
    await handle(event('one'), '100')
    await handle(event('two'), '100')
    const last = handle(event('three'), '100')
    await settle()
    controller.abort()
    await last
    assert.equal(modelCalls, 3)
    assert.deepEqual(writes, ['two'])
    assert.equal(report.errors, 1)
    assert.equal(report.unknown, 1)
})
