import assert from 'node:assert/strict'
import test from 'node:test'
import { NoProviderError } from '@chatluna/ai'
import { QzoneAuthError, QzoneClient, QzoneNotFoundError, QzoneRateLimitError, QzoneRequestError, QzoneValidationError } from 'qzone-sdk'
import { AutoInteractionRuntime } from '../lib/auto-interaction/runtime.js'
import { QzoneManager } from '../lib/qzone/manager.js'

const epoch = Date.parse('2026-11-12T12:00:00Z')
const time = seconds => new Date(epoch + seconds * 1000).toISOString()
const user = id => ({ id, nickname: id })
function comment(id, author = '200', options = {}) {
    return { id, author: user(author), content: '评论 ' + id, createdAt: time(1), kind: 'comment',
        parentId: null, threadRoot: null, replyTo: null, replyToUser: null, ...options }
}
function post(id, authorId, comments = [], seconds = -200) {
    return { key: id, id, authorId, author: user(authorId), content: '动态 ' + id, createdAt: time(seconds),
        comments, commentsComplete: true, media: [], likeCount: 0, commentCount: comments.length, liked: false }
}
function mobilePage(data) {
    return new Response(`<script>window.shine0callback=function(){return "ab"};var FrontPage={data:${JSON.stringify([null, { data }])}};</script>`)
}
function fixture(options = {}) {
    const rows = new Map()
    const self = post('self', '100')
    rows.set(self.id, self)
    const own = [self], friends = [], replies = [], comments = [], decisions = []
    const deps = {
        now: () => new Date(epoch),
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        isBotOnline: () => true, getAccountId: () => '100',
        listFeedPage: async ({ scope, limit }) => ({ items: (scope === 'self' ? own : friends).slice(0, limit), nextCursor: null }),
        getPost: async ({ post }) => {
            if (!rows.has(post.id)) throw new QzoneNotFoundError('missing')
            return rows.get(post.id)
        },
        async comment({ post, content, signal }) {
            signal.throwIfAborted()
            const root = comment('me', '100')
            rows.get(post.id).comments.push(root)
            comments.push({ post: post.id, content })
            return { outcome: 'verified', comment: root }
        },
        async reply({ post, comment, content, signal }) {
            signal.throwIfAborted()
            replies.push({ post: post.id, target: comment.id, content })
            return { outcome: 'unknown' }
        },
        persona: async () => ({ persona: '人设', assistantLabel: '角色' }),
        async decide(input) { decisions.push(input); return { action: 'publish', content: '回应' } }
    }
    const runtime = new AutoInteractionRuntime(deps, {
        enableFriendPostComment: false, whitelistEnabled: false, allowIds: new Set(), monitorLimit: 10,
        maxWritesPerRound: 5, ...options
    })
    return { rows, own, self, friends, replies, comments, deps, decisions, runtime }
}

test('分享动态跨客户端读取时，监控记录和待处理队列保留类型及最新卡片', async () => {
    const f = fixture({ enableFriendPostComment: true })
    const share = { title: '原分享', summary: '摘要', url: 'https://example.invalid/share' }
    const sharePost = async (id, authorId, seconds) => {
        const row = { id: { cellid: id }, userinfo: { user: { uin: authorId } },
            comm: { appid: 202, time: epoch / 1000 + seconds },
            cell_left_thumb: { title: share.title, summary: share.summary, actionturl: share.url } }
        const client = new QzoneClient({ session: { cookies: 'uin=o100; p_skey=test' },
            fetch: async () => mobilePage({ vFeeds: [row] }) })
        try { return (await client.listFeeds({ scope: 'profile', userId: authorId })).items[0] }
        finally { await client.close() }
    }
    const self = await sharePost('self', '100', -200)
    f.own[0] = self
    let complete = false
    const reads = []
    f.deps.getPost = async ({ post: target }) => {
        reads.push(target)
        const selfReads = reads.filter(item => item.id === 'self').length
        const client = new QzoneClient({ session: { cookies: 'uin=o100; p_skey=test', tokens: { '100': 't', '200': 't' } },
            fetch: async url => {
                const request = new URL(url)
                assert.ok(request.pathname.endsWith('/mqzone_detail/shuoshuo'))
                assert.equal(request.searchParams.get('appid'), '202')
                return Response.json({ data: {
                    cell_comm: { appid: 202 }, cell_id: { cellid: target.id }, cell_userinfo: { uin: target.authorId },
                    cell_original: { cell_title: { title: target.id === 'self' ? `自己的分享 ${selfReads}` : '更新后的分享' } },
                    comment: { num: !complete && (target.id === 'friend' || selfReads > 1) ? 1 : 0, list: [] }
                } })
            } })
        const manager = new QzoneManager({ acquire: async () => ({ accountId: '100', cookies: 'p_skey=test' }),
            createClient: () => client, logger: f.deps.logger,
            rebind: { minIntervalSeconds: 0, backoffSeconds: 1, maxBackoffSeconds: 10, maxConsecutiveFailures: 1 } })
        try {
            return await manager.getPost({ post: target })
        } finally { await manager.close() }
    }
    f.deps.decide = async input => { f.decisions.push(input); return { action: 'skip' } }
    await f.runtime.runRound()
    assert.equal(f.runtime.state.monitoredPosts.get(self.key).post.share.title, '自己的分享 1')
    const friend = await sharePost('friend', '200', 1)
    f.friends.push(friend)
    await f.runtime.runRound()
    assert.equal(f.decisions.length, 0)
    assert.equal(f.runtime.state.monitoredPosts.get(self.key).post.share.title, '自己的分享 2')
    assert.equal(f.runtime.state.pendingTriggers.size, 1)
    assert.equal([...f.runtime.state.pendingTriggers.values()][0].post.share.title, '更新后的分享')
    complete = true
    await f.runtime.runRound()
    assert.equal(f.decisions.length, 1)
    assert.deepEqual(f.decisions[0].detail.share, { ...share, title: '更新后的分享' })
    assert.equal(f.runtime.state.pendingTriggers.size, 0)
    assert.ok(reads.every(item => item.share && item.author))
    assert.equal(reads.filter(item => item.id === 'friend')[1].share.title, '更新后的分享')
    assert.equal(f.comments.length + f.replies.length, 0)
})

test('自己空间只监控真实 SDK 当前账号的个人主页；混入别人的帖子不会收到无关评论回复', async t => {
    const f = fixture()
    let acquires = 0
    const requests = []
    const page = { msglist: ['100', '200'].map(uin => ({ tid: uin, uin, content: '动态' })) }
    const manager = new QzoneManager({
        acquire: async () => { acquires++; return { accountId: '100', cookies: 'p_skey=test' } },
        createClient: session => new QzoneClient({ session, fetch: async url => {
            const request = new URL(url)
            requests.push([request.pathname, request.searchParams.get('hostuin')])
            return mobilePage(page)
        } }),
        currentBot: () => ({ selfId: '100', platform: 'onebot' }), logger: f.deps.logger,
        rebind: { minIntervalSeconds: 0, backoffSeconds: 1, maxBackoffSeconds: 10, maxConsecutiveFailures: 1 }
    })
    t.after(() => manager.close())
    f.deps.listFeedPage = query => manager.listFeedPage(query)
    f.deps.getAccountId = () => manager.status().client.accountId
    const comments = new Map([['100', []], ['200', []]])
    f.deps.getPost = async ({ post }) => ({ ...post, commentsComplete: true, comments: comments.get(post.id) })
    await f.runtime.runRound()
    assert.equal(f.runtime.report.phase, 'ready')
    assert.deepEqual([...f.runtime.state.monitoredPosts.values()].map(item => item.post.id), ['100'])
    comments.get('100').push(comment('owned', '300'))
    comments.get('200').push(comment('unrelated', '300'))
    await f.runtime.runRound()
    assert.deepEqual(f.replies.map(r => r.target), ['owned'])
    assert.equal(acquires, 1)
    assert.deepEqual(requests, Array(2).fill(['/mqzone/profile', '100']))
})

test('启动监控读取相册视频详情；缺少评论快照时保留视频并等待完整基线', async t => {
    const f = fixture()
    const id = { cellid: 'album-post' }, userinfo = { user: { uin: 100 } }, comm = { appid: 4 }
    const video = { videoid: 'clip', videourl: 'https://video.qq.com/detail.mp4' }
    const listed = { id, userinfo, comm, operation: { busi_param: { 1: 'clip' } } }
    const requests = []
    const client = new QzoneClient({ session: { cookies: 'uin=o100; p_skey=test' }, fetch: async url => {
        const { pathname } = new URL(url)
        requests.push(pathname)
        if (pathname === '/mqzone/profile') {
            return mobilePage({ vFeeds: [listed] })
        }
        return Response.json({ data: { cell_id: id, cell_userinfo: userinfo, cell_comm: comm, cell_video: video } })
    } })
    const manager = new QzoneManager({ acquire: async () => ({ accountId: '100', cookies: 'p_skey=test' }),
        createClient: () => client, logger: f.deps.logger,
        rebind: { minIntervalSeconds: 0, backoffSeconds: 1, maxBackoffSeconds: 10, maxConsecutiveFailures: 1 } })
    t.after(() => manager.close())
    f.deps.listFeedPage = query => manager.listFeedPage(query)
    f.deps.getPost = query => manager.getPost(query)
    await f.runtime.runRound()
    assert.deepEqual(requests, ['/mqzone/profile', '/webapp/json/mqzone_detail/photo'])
    assert.equal(f.runtime.report.phase, 'ready')
    const monitored = [...f.runtime.state.monitoredPosts.values()][0]
    assert.equal(monitored.post.media[0].url, video.videourl)
    assert.equal(monitored.baselineReady, false)
    assert.equal(f.decisions.length, 0)
})

test('正式 SDK 分页读取相册评论，恢复基线后仅为新增评论生成一次模型决策', async t => {
    for (const batch of ['', 'batch-a']) await t.test(batch || '无批次视频', async t => {
        const f = fixture()
        const id = { cellid: 'album', subid: batch }
        const userinfo = { user: { uin: 100 } }, comm = { appid: 4, time: epoch / 1000 - 200 }
        const video = { videoid: 'clip', videourl: 'https://video.qq.com/detail.mp4' }
        const listed = { id, userinfo, comm, video, operation: { busi_param: { 1: 'clip', 20: 'album' } } }
        const roots = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, content: `评论 ${i + 1}`,
            postTime: epoch / 1000 - 1, poster: { id: 200, name: '好友' }, replies: [] }))
        roots[0].replies.push({ id: 1, content: '历史回复', postTime: epoch / 1000 - 1,
            poster: { id: 300, name: '另一位好友' } })
        let mode = 'incomplete', authFailed = false, acquires = 0, detailReads = 0
        const starts = [], detailObjects = new WeakSet(), snapshots = [], logs = []
        f.deps.logger.warn = msg => logs.push(msg)
        const manager = new QzoneManager({
            acquire: async () => { acquires++; return { accountId: '100', cookies: 'p_skey=test' } },
            currentBot: () => ({ selfId: '100', platform: 'onebot' }), logger: f.deps.logger,
            rebind: { minIntervalSeconds: 0, backoffSeconds: 1, maxBackoffSeconds: 10, maxConsecutiveFailures: 1 },
            createClient: session => new QzoneClient({ session, fetch: async (url, init) => {
                assert.equal(init.method, 'GET')
                const { pathname, searchParams } = new URL(url)
                if (pathname === '/mqzone/profile' || pathname === '/mqzone/index') {
                    return mobilePage({ vFeeds: [listed] })
                }
                if (pathname === '/webapp/json/mqzone_detail/photo') {
                    detailReads++
                    return Response.json({ data: { cell_id: id, cell_userinfo: userinfo, cell_comm: comm, cell_video: video } })
                }
                assert.ok(pathname.endsWith('cgi_pcomment_xml_v2'))
                assert.equal(searchParams.get('topicId'), batch ? 'album_clip_batch-a_4' : 'album_clip_0_0')
                const start = Number(searchParams.get('start'))
                starts.push(start)
                if (mode === 'auth' && start === 100 && !authFailed) {
                    authFailed = true
                    roots[0].content = '续绑后更新的评论'
                    return new Response(null, { status: 401 })
                }
                const total = mode === 'zero' ? 0 : roots.length
                const comments = mode === 'incomplete' || mode === 'zero' ? [] : roots.slice(start, start + 20)
                return Response.json({ code: 0, data: { total, cmt_reply_total: total ? total + 1 : 0, comments } })
            } })
        })
        t.after(async () => { await f.runtime.stop(); await manager.close() })
        f.deps.listFeedPage = query => manager.listFeedPage(query)
        f.deps.getPost = async query => {
            const snapshot = await manager.getPost(query)
            detailObjects.add(snapshot)
            return snapshot
        }
        f.deps.decide = async ({ detail }) => {
            snapshots.push(detail)
            return { action: 'skip' }
        }
        await f.runtime.runRound()
        const monitored = [...f.runtime.state.monitoredPosts.values()][0]
        assert.equal(monitored.baselineReady, false)
        mode = 'complete'
        starts.length = 0
        await f.runtime.runRound()
        assert.deepEqual(starts, [0, 20, 40, 60, 80, 100])
        assert.equal(monitored.baselineReady, true)
        assert.equal(monitored.seenComments.size, 102)
        assert.ok(detailObjects.has(monitored.post), '监控保留原始 SDK 对象')
        assert.equal(snapshots.length, 0, '恢复时不回复历史评论')
        roots.push({ id: 102, content: '新增评论', postTime: epoch / 1000 + 1,
            poster: { id: 200, name: '好友' }, replies: [] })
        await f.runtime.runRound()
        await f.runtime.runRound()
        assert.equal(snapshots.length, 1)
        assert.deepEqual(f.replies, [])
        assert.equal(snapshots[0].comments.length, 103)
        assert.equal(snapshots[0].commentCount, 102)
        assert.equal(snapshots[0].commentsComplete, true)
        assert.equal(f.runtime.report.round.incompleteSnapshots, 0)
        assert.deepEqual(logs, [])
        mode = 'zero'
        const zero = await manager.getPost({ post: monitored.post })
        assert.deepEqual(zero.comments, [])
        assert.equal(zero.commentCount, 0)
        assert.equal(zero.commentsComplete, true)
        mode = 'auth'
        starts.length = 0
        const beforeDetails = detailReads
        const recovered = await manager.getPost({ post: monitored.post })
        assert.equal(acquires, 2)
        assert.equal(detailReads - beforeDetails, 2, '评论第二页鉴权失败后从详情重读')
        assert.deepEqual(starts, [0, 20, 40, 60, 80, 100, 0, 20, 40, 60, 80, 100])
        assert.equal(recovered.comments.length, 103)
        assert.equal(recovered.comments[0].content, '续绑后更新的评论')
        assert.equal(recovered.commentsComplete, true)
    })
})

test('详情补齐上传批次后继续跟踪同一条动态，写后刷新与删除清理沿用初始监控索引', async t => {
    const f = fixture({ maxWritesPerRound: 1 })
    const card = { id: { cellid: 'album' }, comm: { appid: 4, time: epoch / 1000 + 1 }, userinfo: { user: { uin: 100 } } }
    const detail = { ...card, id: { cellid: 'album', subid: 'batch' }, operation: { busi_param: { 1: 'photo', 20: 'album' } } }
    const root = id => ({ id, content: String(id), poster: { id: 200 }, postTime: epoch / 1000 + id })
    const comments = [root(1), root(2)]
    const client = new QzoneClient({ session: { accountId: '100', cookies: 'p_skey=test' }, fetch: async url => {
        const { pathname } = new URL(url)
        if (pathname === '/mqzone/profile') return mobilePage({ vFeeds: [card] })
        if (pathname.endsWith('/mqzone_detail/photo')) return Response.json({ data: detail })
        assert.ok(pathname.endsWith('/cgi_pcomment_xml_v2'))
        return Response.json({ code: 0, data: { total: comments.length, cmt_reply_total: comments.length, comments } })
    } })
    t.after(() => client.close())
    const [listed] = (await client.listFeeds({ scope: 'profile', userId: '100' })).items
    f.own.length = 0
    f.deps.getPost = query => client.getPost({ ...query, comments: 'all' })
    const writes = []
    f.deps.reply = async ({ post, comment }) => {
        assert.equal(comment.postKey, post.key)
        writes.push(comment.id)
        if (writes.length === 1) comments.push(root(3))
        return { outcome: 'verified' }
    }
    await f.runtime.runRound()
    f.own.push(listed)
    await f.runtime.runRound()
    const { monitoredPosts, pendingTriggers } = f.runtime.state
    const refreshed = monitoredPosts.get(listed.key).post
    assert.notEqual(refreshed.key, listed.key)
    assert.equal(pendingTriggers.size, 2)
    f.own[0] = refreshed
    await f.runtime.runRound()
    await f.runtime.runRound()
    assert.equal(monitoredPosts.size, 1)
    assert.deepEqual(writes, ['1', '2', '3'])
    comments.push(root(4), root(5))
    await f.runtime.runRound()
    assert.equal(pendingTriggers.size, 1)
    f.deps.getPost = async () => { throw new QzoneNotFoundError('deleted') }
    await f.runtime.runRound()
    assert.equal(monitoredPosts.size, 0)
    assert.equal(pendingTriggers.size, 0)
    assert.deepEqual(writes, ['1', '2', '3', '4'])
})

test('同相册同楼层的不同上传批次分别回复，无批次视频在写入前拒绝回复', async t => {
    const f = fixture()
    const writes = [], errors = []
    const cards = ['', 'a', 'b'].map(batch => ({
        id: { cellid: 'album', subid: batch }, comm: { appid: 4, time: epoch / 1000 - 20 },
        userinfo: { user: { uin: 100 } }, video: { videoid: 'clip', videourl: 'https://video.qq.com/clip.mp4' },
        operation: { busi_param: { 1: 'clip', 20: 'album' } }
    }))
    const roots = new Map(cards.map(({ id: { subid } }) => [
        subid ? `album_clip_${subid}_4` : 'album_clip_0_0',
        { id: 7, content: '历史评论', postTime: epoch / 1000 - 15, poster: { id: 200 }, replies: [] }
    ]))
    const manager = new QzoneManager({
        acquire: async () => ({ accountId: '100', cookies: 'p_skey=test' }), logger: f.deps.logger,
        rebind: { minIntervalSeconds: 0, backoffSeconds: 1, maxBackoffSeconds: 10, maxConsecutiveFailures: 1 },
        createClient: session => new QzoneClient({ session, fetch: async (url, init) => {
            const { pathname, searchParams } = new URL(url)
            if (init.method === 'POST') {
                const form = new URLSearchParams(init.body)
                const topic = form.get('topicId'), content = form.get('content')
                writes.push([pathname.split('/').pop(), topic, form.get('commentId'), form.get('commentUin'), content])
                roots.get(topic).replies.push({ id: 10, content, postTime: Math.floor(Date.now() / 1000), poster: { id: 100 } })
                return Response.json({ code: 0 })
            }
            if (pathname === '/mqzone/profile') return mobilePage({ vFeeds: cards })
            if (pathname.endsWith('/mqzone_detail/photo')) {
                return Response.json({ data: cards.find(card => card.id.subid === searchParams.get('subid')) })
            }
            assert.ok(pathname.endsWith('/cgi_pcomment_xml_v2'))
            const root = roots.get(searchParams.get('topicId'))
            return Response.json({ code: 0, data: { total: 1, cmt_reply_total: 1 + root.replies.length, comments: [root] } })
        } })
    })
    t.after(() => manager.close())
    f.deps.listFeedPage = query => manager.listFeedPage(query)
    f.deps.getPost = query => manager.getPost(query)
    f.deps.reply = async request => {
        try { return await manager.reply(request) }
        catch (error) { errors.push(error); throw error }
    }
    f.deps.decide = async ({ activeComment }) => ({ action: 'publish', content: activeComment.content })
    await f.runtime.runRound()
    assert.equal(f.runtime.state.monitoredPosts.size, 3)
    assert.ok([...f.runtime.state.monitoredPosts.values()].every(item => item.baselineReady && item.post.id === 'album'))
    for (const [topic, root] of roots) {
        root.replies.push({ id: 9, content: topic, postTime: epoch / 1000 + 1, poster: { id: 300, name: 'Friend' } })
    }
    await f.runtime.runRound()
    assert.equal(f.runtime.report.round.verified, 2)
    await f.runtime.runRound()
    assert.deepEqual(writes, ['album_clip_a_4', 'album_clip_b_4'].map(topic =>
        ['cgi_add_icreply_v2', topic, '7', '200', `@{uin:300,nick:Friend,auto:1} ${topic}`]))
    assert.equal(errors.length, 1)
    assert.ok(errors[0] instanceof QzoneValidationError)
    assert.match(errors[0].message, /仅支持回复已定位上传批次/)
})

test('正常轮询安静，调试时每轮提示一次；读取失败与没有评论分别处理', async () => {
    for (const debug of [false, true]) {
        const f = fixture({ debug })
        const lines = []
        f.deps.logger.info = f.deps.logger.warn = line => lines.push(line)
        await f.runtime.runRound()
        await f.runtime.runRound()
        const check = '事件：检查新动态和评论'
        assert.deepEqual(lines, debug ? [check, check] : [])
        lines.length = 0
        f.deps.getPost = async () => { throw Error('network') }
        await f.runtime.runRound()
        const failure = '错误：读取动态及评论失败，等待下一轮重试；动态：self'
        assert.deepEqual(lines, debug ? [check, failure] : [failure])
    }
})

test('自动回复按空间回执报告结果，不把受理或未知结果写成成功', async () => {
    const f = fixture()
    const lines = []
    f.deps.logger.info = f.deps.logger.warn = line => lines.push(line)
    await f.runtime.runRound()
    for (const [outcome, message] of [
        ['verified', '事件：已在自己的动态下回复一条评论'],
        ['accepted', '事件：回复已受理，结果待核实'],
        ['unknown', '错误：回复发送结果未知'],
        ['already-applied', '事件：回复已存在']
    ]) {
        f.self.comments.push(comment(outcome))
        f.deps.reply = async () => ({ outcome })
        await f.runtime.runRound()
        assert.deepEqual(lines.splice(0), [message])
    }
})

test('已删除动态不阻断基线或扫描；临时网络错误保留下一轮重试', async () => {
    const f = fixture()
    f.own.unshift(post('gone-before-start', '100'))
    await f.runtime.runRound()
    assert.equal(f.runtime.report.phase, 'ready')
    assert.deepEqual([...f.runtime.state.monitoredPosts.keys()], [f.self.key])
    const valid = post('valid', '100', [comment('new-on-valid')], 3)
    f.own.unshift(post('gone-after-start', '100', [], 2), valid)
    f.rows.set(valid.id, valid)
    const read = f.deps.getPost
    let first = true
    f.deps.getPost = request => {
        if (request.post.id === valid.id && first) { first = false; throw Error('network') }
        return read(request)
    }
    await f.runtime.runRound()
    assert.equal(f.runtime.report.lastError, 'round-read')
    await f.runtime.runRound()
    assert.deepEqual(f.replies.map(r => r.target), ['new-on-valid'])
    assert.equal(f.runtime.state.monitoredPosts.has('gone-after-start'), false)
})

test('互动模型不可用时整轮暂停；恢复后再处理待回复的评论', async () => {
    const f = fixture()
    await f.runtime.runRound()
    f.self.comments.push(comment('a'), comment('b'))
    const available = f.deps.decide
    let attempts = 0
    f.deps.decide = async () => { attempts++; throw new NoProviderError({ message: '模型已移除' }) }
    await f.runtime.runRound()
    assert.equal(attempts, 1)
    assert.equal(f.runtime.report.lastError, 'model-unavailable')
    assert.equal(f.runtime.report.pendingTriggers, 2)
    assert.equal(f.replies.length, 0)
    f.deps.decide = available
    await f.runtime.runRound()
    assert.deepEqual(f.replies.map(reply => reply.target), ['a', 'b'])
})

test('基线等选中账号上线；已有评论、基线时刻以前的迟到评论、自己和白名单外用户均不触发', async () => {
    const f = fixture({ whitelistEnabled: true, allowIds: new Set(['200']) })
    let online = false
    f.deps.isBotOnline = () => online
    f.self.comments.push(comment('old'))
    await f.runtime.runRound()
    assert.equal(f.runtime.report.phase, 'waiting-bot')
    online = true
    await f.runtime.runRound()
    f.self.comments.push(comment('late', '200', { createdAt: time(-1) }), comment('self', '100'), comment('no', '300'), comment('new'))
    await f.runtime.runRound()
    await f.runtime.runRound()
    assert.deepEqual(f.replies.map(r => r.target), ['new'])
})

test('不完整的评论快照不推进；同一快照只处理一次，每轮写入不超过上限', async () => {
    const f = fixture({ maxWritesPerRound: 1 })
    await f.runtime.runRound()
    f.self.comments.push(comment('a'), comment('b'))
    f.self.commentsComplete = false
    await f.runtime.runRound()
    assert.equal(f.runtime.report.round.incompleteSnapshots, 1)
    assert.deepEqual(f.replies, [])
    f.self.commentsComplete = true
    await f.runtime.runRound()
    assert.equal(f.runtime.report.pendingTriggers, 1)
    await f.runtime.runRound()
    await f.runtime.runRound()
    assert.deepEqual(f.replies.map(r => r.target), ['a', 'b'])
    const saved = f.self.comments
    f.self.comments = []
    await f.runtime.runRound()
    f.self.comments = saved
    await f.runtime.runRound()
    assert.deepEqual(f.replies.map(r => r.target), ['a', 'b'])
})

test('先评论新的好友动态，随后只跟进自己的评论串及允许的发言人，忽略无关线程与自己', async () => {
    const f = fixture({ enableFriendPostComment: true, whitelistEnabled: true, allowIds: new Set(['200', '300']) })
    const old = post('old', '200')
    f.friends.push(old)
    await f.runtime.runRound()
    const newer = post('friend', '200', [], 1)
    const no = post('no', '400', [], 1)
    const own = post('own', '100', [], 1)
    f.rows.set('friend', newer)
    f.friends.unshift(newer, no, own)
    await f.runtime.runRound()
    assert.deepEqual(f.comments.map(r => r.post), ['friend'])
    const root = { id: 'me', authorId: '100' }
    newer.comments.push(comment('other-root', '300'), comment('reply', '300', { kind: 'reply', threadRoot: root }),
        comment('wrong-thread', '300', { kind: 'reply', threadRoot: { id: 'other-root', authorId: '300' } }),
        comment('no-access', '400', { kind: 'reply', threadRoot: root }), comment('echo', '100', { kind: 'reply', threadRoot: root }))
    await f.runtime.runRound()
    assert.deepEqual(f.replies.map(r => r.target), ['reply'])
    assert.equal(f.decisions[1].activeComment.id, 'reply')
})

test('好友评论已发表但最新评论没读全：提醒下轮重读，不重发评论', async () => {
    const f = fixture({ enableFriendPostComment: true })
    const lines = []
    f.deps.logger.info = f.deps.logger.warn = line => lines.push(line)
    await f.runtime.runRound()
    const friend = post('friend', '200', [], 1)
    f.rows.set(friend.id, friend)
    f.friends.push(friend)
    const submit = f.deps.comment
    f.deps.comment = async request => {
        const result = await submit(request)
        friend.commentsComplete = false
        return result
    }
    await f.runtime.runRound()
    assert.deepEqual(lines, ['事件：已在一条好友动态下发表评论', '错误：部分评论读取失败，等待下一轮重试'])
    assert.equal(f.runtime.report.round.incompleteSnapshots, 1)
    friend.commentsComplete = true
    await f.runtime.runRound()
    assert.equal(f.runtime.report.round.incompleteSnapshots, 0)
    assert.equal(f.comments.length, 1)
})

test('写之前刷新详情：已删除的好友动态出队、普通网络错误留待下轮，SDK 写失败绝不重发', async () => {
    const f = fixture({ enableFriendPostComment: true, monitorLimit: 0 })
    await f.runtime.runRound()
    const gone = post('gone', '200', [], 1)
    const newer = post('friend', '200', [], 1)
    f.rows.set(newer.id, newer)
    f.friends.push(gone, newer)
    let networkFailures = 1, attempted = 0
    f.deps.getPost = async ({ post }) => {
        if (!f.rows.has(post.id)) throw new QzoneNotFoundError('gone')
        if (networkFailures-- > 0) throw Error('network')
        return f.rows.get(post.id)
    }
    f.deps.comment = async () => { attempted++; throw Error('write failed') }
    await f.runtime.runRound()
    assert.equal(f.runtime.report.pendingTriggers, 1)
    await f.runtime.runRound()
    await f.runtime.runRound()
    assert.equal(f.runtime.report.pendingTriggers, 0)
    assert.equal(attempted, 1)
})

test('仅自动评论时，好友列表补齐批次后只评论一次，同时间的另一批次仍获评论', async () => {
    const f = fixture({ enableFriendPostComment: true, monitorLimit: 0 })
    await f.runtime.runRound()
    const listed = post('album', '200', [], 1)
    const first = { ...listed, key: 'batch-a' }, second = { ...listed, key: 'batch-b' }
    f.friends.push(listed)
    f.deps.getPost = async ({ post }) => post === listed ? first : post
    const writes = []
    f.deps.comment = async ({ post }) => { writes.push(post.key); return { outcome: 'verified' } }
    await f.runtime.runRound()
    f.friends.splice(0, 1, first, second)
    await f.runtime.runRound()
    assert.equal(f.runtime.report.monitoredPosts, 0)
    assert.deepEqual(writes, ['batch-a', 'batch-b'])
})

test('好友 Feed 每轮至多六页，游标失效重扫后已评论的帖子不会重发，同一时间戳能识别不同动态', async () => {
    const f = fixture({ enableFriendPostComment: true, monitorLimit: 0, maxWritesPerRound: 20 })
    await f.runtime.runRound()
    const posts = Array.from({ length: 7 }, (_, n) => post(String(n), '200', [], 20 - n))
    posts.forEach(p => f.rows.set(p.id, p))
    let evicted = true
    f.deps.listFeedPage = async ({ cursor }) => {
        const n = Number(cursor ?? 0)
        if (n === 6 && evicted) { evicted = false; throw new QzoneValidationError('cursor expired') }
        return { items: [posts[n]], nextCursor: n < 6 ? String(n + 1) : null }
    }
    for (let i = 0; i < 4; i++) await f.runtime.runRound()
    assert.deepEqual(f.comments.map(r => r.post).sort(), ['0','1','2','3','4','5','6'])
    const same = post('same-second', '200', [], 20)
    f.rows.set(same.id, same)
    f.deps.listFeedPage = async () => ({ items: [same, posts[0]], nextCursor: null })
    await f.runtime.runRound()
    assert.deepEqual(f.comments.slice(7).map(r => r.post), ['same-second'])
})

test('分页游标重复时不困在该页；下一轮重扫找到更新的帖子且不重发', async () => {
    const f = fixture({ enableFriendPostComment: true, monitorLimit: 0 })
    await f.runtime.runRound()
    const first = post('first', '200', [], 1)
    const latest = post('latest', '200', [], 2)
    f.rows.set(first.id, first)
    f.rows.set(latest.id, latest)
    const cursors = []
    f.deps.listFeedPage = async ({ cursor }) => {
        cursors.push(cursor)
        return { items: [first], nextCursor: 'same' }
    }
    await f.runtime.runRound()
    assert.deepEqual(cursors, [undefined, 'same'])
    f.deps.listFeedPage = async ({ cursor }) => {
        assert.equal(cursor, undefined)
        return { items: [latest, first], nextCursor: null }
    }
    await f.runtime.runRound()
    assert.deepEqual(f.comments.map(x => x.post), ['first', 'latest'])
})

test('基线读取失败不提交部分水位；缺失的首个完整快照仅作为基线，新回复从下一张快照开始', async () => {
    const f = fixture()
    const get = f.deps.getPost
    f.deps.getPost = async () => { throw Error('offline') }
    await f.runtime.runRound()
    assert.equal(f.runtime.report.phase, 'failed')
    assert.equal(f.runtime.report.baselineCompletedAt, null)
    f.deps.getPost = get
    f.self.commentsComplete = false
    f.self.comments.push(comment('historical'))
    await f.runtime.runRound()
    f.self.commentsComplete = true
    f.self.comments.push(comment('first-complete'))
    await f.runtime.runRound()
    assert.deepEqual(f.replies, [])
    f.self.comments.push(comment('newer'))
    await f.runtime.runRound()
    assert.deepEqual(f.replies.map(r => r.target), ['newer'])
})

for (const endpoint of ['post.detail.h5', 'post.comments.album']) test(`单条${endpoint}业务错误保留监控，首次恢复只记录已有评论`, async () => {
    const f = fixture({ enableFriendPostComment: true })
    for (let i = 0; i < 9; i++) {
        const other = post(String(i), '100')
        f.rows.set(other.id, other)
        f.own.push(other)
    }
    const read = f.deps.getPost
    let unavailable = true
    f.deps.getPost = request => {
        if (request.post === f.self && unavailable) {
            throw new QzoneRequestError('私有响应', { context: {
                endpoint, serviceCode: -20503, statusCode: 200, responseSnippet: '私有响应'
            } })
        }
        return read(request)
    }
    const warnings = []
    f.deps.logger.warn = message => warnings.push(message)
    await f.runtime.runRound()
    const { monitoredPosts, friendFeedWatermark } = f.runtime.state
    assert.equal(f.runtime.report.phase, 'ready')
    assert.ok(friendFeedWatermark)
    assert.equal(monitoredPosts.size, 10)
    const waiting = monitoredPosts.get(f.self.key)
    assert.equal(waiting.post, f.self)
    assert.equal(waiting.baselineReady, false)
    assert.equal([...monitoredPosts.values()].filter(p => p.baselineReady).length, 9)
    assert.deepEqual([f.decisions, f.replies, f.comments], [[], [], []])

    f.own[1].comments.push(comment('healthy'))
    await f.runtime.runRound()
    const suffix = `失败，等待下一轮重试；动态：self；接口：${endpoint}；业务码：-20503；HTTP 200`
    assert.deepEqual(warnings.slice(0, 2), Array(2).fill(`错误：读取动态及评论${suffix}`))
    assert.deepEqual(f.replies.map(r => r.target), ['healthy'])

    unavailable = false
    f.self.commentsComplete = false
    f.self.comments.push(comment('backlog'))
    await f.runtime.runRound()
    assert.equal(waiting.baselineReady, false)
    f.self.commentsComplete = true
    f.deps.now = () => new Date(time(10))
    f.self.comments.push(comment('first-complete'))
    await f.runtime.runRound()
    assert.equal(waiting.baselineReady, true)
    f.self.comments.push(comment('late-history', '200', { createdAt: time(5) }),
        comment('new', '200', { createdAt: time(11) }))
    await f.runtime.runRound()
    await f.runtime.runRound()
    assert.deepEqual(f.replies.map(r => r.target), ['healthy', 'new'])
})

test('全局读取错误保留失败步骤，不提交部分启动基线', async () => {
    const context = { endpoint: 'post.detail.h5', serviceCode: -3000 }
    for (const [step, install] of [
        ['读取自身动态列表', f => { f.deps.listFeedPage = async () => { throw Error('offline') } }],
        ['读取动态及评论', f => { f.deps.getPost = async () => { throw new QzoneAuthError('auth', { context }) } }],
        ['读取动态及评论', f => { f.deps.getPost = async () => { throw new QzoneRateLimitError('limit', { context }) } }],
        ['读取动态及评论', f => { f.deps.getPost = async () => { throw new QzoneRequestError('feed', { context: { endpoint: 'feed.profile', serviceCode: -1 } }) } }],
        ['读取动态及评论', f => { f.deps.getPost = async () => { throw new QzoneAuthError('auth', { context: { ...context, endpoint: 'post.comments.album' } }) } }],
        ['读取动态及评论', f => { f.deps.getPost = async () => { throw new QzoneRateLimitError('limit', { context: { ...context, endpoint: 'post.comments.album' } }) } }],
        ['读取好友动态列表', f => {
            const list = f.deps.listFeedPage
            f.deps.listFeedPage = q => { if (q.scope === 'friends') throw Error('offline'); return list(q) }
        }],
        ['读取空间账号', f => { f.deps.getAccountId = () => null }]
    ]) {
        const f = fixture({ enableFriendPostComment: true })
        const errors = []
        f.deps.logger.error = message => errors.push(message)
        install(f)
        await f.runtime.runRound()
        assert.equal(f.runtime.report.phase, 'failed')
        assert.equal(f.runtime.report.baselineCompletedAt, null)
        assert.equal(f.runtime.report.monitoredPosts, 0)
        assert.equal(f.runtime.state.friendFeedWatermark, null)
        assert.equal(errors.length, 1)
        assert.ok(errors[0].includes(`启动时${step}失败`))
    }
})

test('好友动态评论没有所属机器人的明确楼层时不开始跟帖', async () => {
    for (const result of [{ outcome: 'accepted' }, { outcome: 'unknown' },
        { outcome: 'accepted', reference: { id: 'root', authorId: '999' } }]) {
        const f = fixture({ enableFriendPostComment: true })
        await f.runtime.runRound()
        const friend = post('f', '200', [], 1)
        f.rows.set(friend.id, friend)
        f.friends.push(friend)
        f.deps.comment = async () => result
        await f.runtime.runRound()
        assert.equal(f.runtime.report.monitoredPosts, 1)
        friend.comments.push(comment('new', '200', { kind: 'reply', threadRoot: { id: 'root', authorId: '999' } }))
        await f.runtime.runRound()
        assert.deepEqual(f.replies, [])
        assert.equal(f.decisions.length, 1)
    }
})

test('每轮写入有限时依次优先好友动态中的机器人评论串、自己的评论、好友新动态', async () => {
    const f = fixture({ enableFriendPostComment: true, maxWritesPerRound: 1 })
    await f.runtime.runRound()
    const friend = post('f', '200', [], 1)
    f.rows.set(friend.id, friend)
    f.friends.push(friend)
    await f.runtime.runRound()
    friend.comments.push(comment('thread', '201', { kind: 'reply', threadRoot: { id: 'me', authorId: '100' } }))
    f.self.comments.push(comment('own'))
    const extra = post('g', '200', [], 2)
    f.rows.set(extra.id, extra)
    f.friends.unshift(extra)
    for (let i = 0; i < 3; i++) await f.runtime.runRound()
    assert.deepEqual(f.decisions.map(x => x.trigger.kind), ['friend-post', 'friend-thread-reply', 'self-comment', 'friend-post'])
})

test('挂载时离线只等待；Satori 上线立即建立基线，定时轮询与实例卸载成对释放', async t => {
    const { registerAutoInteraction } = await import('../lib/auto-interaction/index.js')
    t.mock.timers.enable({ apis: ['setInterval'] })
    let online = false, reads = 0, dispose, onStatus
    const ctx = {
        logger: { debug() {}, info() {}, warn() {}, error: assert.fail },
        effect(fn) { dispose = fn() },
        on(event, fn) { assert.equal(event, 'bot-status-updated'); onStatus = fn }
    }
    const reports = { interaction: null }
    const qzone = {
        status: () => ({ bot: online ? { selfId: '100' } : null, client: { accountId: '100' } }),
        async listFeedPage() { reads++; return { items: [], nextCursor: null } }
    }
    const cfg = { personaPresetId: 'p', subModel: '@small', enableFriendPostComment: false, enableInteractionWhitelist: true,
        interactionAllowUserIds: ['200'], interactionMonitorPostLimit: 5, interactionMaxWritesPerRound: 3, interactionPollIntervalMinutes: 1 }
    registerAutoInteraction(ctx, cfg, qzone, reports)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reports.interaction().phase, 'waiting-bot')
    assert.equal(reads, 0)
    online = true
    onStatus()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reports.interaction().phase, 'ready')
    assert.equal(reads, 1)
    t.mock.timers.tick(60_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 2)
    await dispose()
    assert.equal(reports.interaction, null)
    t.mock.timers.tick(120_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 2)
})

test('上一轮未结束时共享同次工作；卸载中止在途决策并等待，不会继续评论', async () => {
    const f = fixture()
    await f.runtime.runRound()
    f.self.comments.push(comment('trigger'))
    const entered = Promise.withResolvers(), finish = Promise.withResolvers()
    let signal
    f.deps.decide = async (_input, current) => {
        signal = current
        entered.resolve()
        await finish.promise
        return { action: 'publish', content: '太迟' }
    }
    const first = f.runtime.runRound()
    await entered.promise
    assert.equal(f.runtime.runRound(), first)
    let stopped = false
    const stop = f.runtime.stop().then(() => { stopped = true })
    await Promise.resolve()
    assert.ok(signal.aborted)
    assert.equal(stopped, false)
    finish.resolve()
    await stop
    assert.deepEqual(f.replies, [])
    await f.runtime.runRound()
    assert.deepEqual(f.replies, [])
})
