import { QzoneError, QzoneNotFoundError, QzoneRequestError, QzoneValidationError } from 'qzone-sdk'
import { ModelError } from '@chatluna/ai'
import type {
    CommentMutationResult,
    CommentOptions,
    FeedPage,
    QzonePost,
    QzoneComment,
    ReplyOptions
} from 'qzone-sdk'
import {
    advanceFeedWatermark,
    baselineMonitoredPost,
    createFeedWatermark,
    createFriendPostTrigger,
    createInteractionRuntimeState,
    createMonitoredPost,
    discoverCommentTriggers,
    enqueueTrigger,
    findCommentByKey,
    type FeedWatermark,
    type InteractionRuntimeState,
    type MonitoredPost,
    isInteractionActorAllowed,
    isCommentInBotThread,
    isPostAfterWatermark,
    type PendingTrigger,
    removeMonitoredPost,
    sortPendingTriggers,
    trimMonitoredPosts
} from './state.js'
import {
    emptyRoundStats,
    initialInteractionReport,
    type InteractionErrorKind,
    type InteractionPhase,
    type InteractionReport,
    type InteractionRoundStats
} from './report.js'
import { type QzoneManager, QzoneWriteAuthError } from '../qzone/manager.js'
import type { Logger } from 'cordis'

const FEED_PAGE_LIMIT = 6
const FEED_PAGE_SIZE = 20

export interface AutoInteractionDeps {
    readonly now: () => Date
    readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>
    readonly isBotOnline: () => boolean
    readonly listFeedPage: (request: {
        readonly scope: 'self' | 'friends'
        readonly limit: number
        readonly cursor?: string
        readonly signal?: AbortSignal
    }) => Promise<FeedPage>
    readonly getPost: QzoneManager['getPost']
    readonly comment: (
        request: CommentOptions
    ) => Promise<CommentMutationResult>
    readonly reply: (request: ReplyOptions) => Promise<CommentMutationResult>
    readonly getAccountId: () => string | null
    readonly persona: () => Promise<{ persona: string; assistantLabel: string }>
    readonly decide: (input: {
        detail: QzonePost
        trigger: PendingTrigger
        activeComment: QzoneComment | null
        persona: string
        assistantLabel: string
    }, signal: AbortSignal) => Promise<{ action: 'skip' } | { action: 'publish'; content: string }>

}

export interface AutoInteractionOptions {
    readonly debug: boolean
    readonly enableFriendPostComment: boolean
    readonly whitelistEnabled: boolean
    readonly allowIds: ReadonlySet<string>
    readonly monitorLimit: number
    readonly maxWritesPerRound: number
}

const postTimestamp = (post: QzonePost, fallback: number): number => {
    if (post.createdAt === null) return fallback
    const parsed = Date.parse(post.createdAt)
    return Number.isFinite(parsed) ? parsed : fallback
}

type RoundStats = { -readonly [K in keyof InteractionRoundStats]: InteractionRoundStats[K] }

function readFailure(step: string, error: unknown, postId?: string): string {
    const fields = [`${step}失败，等待下一轮重试`]
    if (postId) fields.push(`动态：${postId}`)
    if (error instanceof QzoneError && error.context) {
        const { endpoint, serviceCode, statusCode } = error.context
        if (endpoint) fields.push(`接口：${endpoint}`)
        if (serviceCode !== undefined) fields.push(`业务码：${serviceCode}`)
        if (statusCode !== undefined) fields.push(`HTTP ${statusCode}`)
    }
    return fields.join('；')
}

export class AutoInteractionRuntime {
    private currentReport: InteractionReport

    get report(): InteractionReport {
        return this.currentReport
    }

    state: InteractionRuntimeState = createInteractionRuntimeState()
    readonly #deps: AutoInteractionDeps
    readonly #options: AutoInteractionOptions
    readonly #controller = new AbortController()
    #selfWatermark: FeedWatermark | null = null
    // 去重仅覆盖本次好友 Feed 翻页，完成后由水位接管。
    readonly #friendScanKeys = new Set<string>()
    #inFlight: Promise<void> | undefined
    #friendFeedCursor: string | undefined
    #friendFeedCandidateWatermark: FeedWatermark | null = null
    #botId: string | null = null
    #roundStartedAt: string | null = null
    #lastRoundAt: string | null = null
    #lastRound: InteractionRoundStats | null = null
    #lastError: InteractionErrorKind | null = null

    constructor(deps: AutoInteractionDeps, options: AutoInteractionOptions) {
        this.#deps = deps
        this.#options = options
        this.currentReport = initialInteractionReport('waiting-bot', '等待建立启动基线', options.monitorLimit, options.maxWritesPerRound)
    }

    get stopped(): boolean {
        return this.#controller.signal.aborted
    }

    async stop(): Promise<void> {
        this.#controller.abort()
        await this.#inFlight
    }

    runRound(): Promise<void> {
        if (this.stopped) return Promise.resolve()
        if (!this.#inFlight) {
            this.#inFlight = Promise.resolve().then(() => {
                if (!this.stopped) return this.#poll()
            }).finally(() => { this.#inFlight = undefined })
        }
        return this.#inFlight
    }

    async #poll(): Promise<void> {
        if (this.state.baseline !== 'ready' && !this.#deps.isBotOnline()) {
            this.#lastError = null
            this.#setReport('waiting-bot', '所选机器人上线后自动建立基线')
            return
        }
        if (this.#options.debug) this.#deps.logger.info('事件：检查新动态和评论')
        if (this.state.baseline !== 'ready') {
            await this.establishBaseline()
            return
        }
        const stats: RoundStats = emptyRoundStats()
        this.#roundStartedAt = this.#deps.now().toISOString()
        this.#lastError = null
        this.#setReport('running', '正在轮询', stats)
        try {
            await this.#discoverMonitoredComments(stats)
            if (this.stopped) return
            try { await this.#discoverSelfPosts(stats) }
            catch {
                if (this.stopped) return
                this.#recordError('round-read', stats, '读取自身动态失败')
            }
            if (this.stopped) return
            try { await this.#discoverFriendPosts(stats) }
            catch {
                if (this.stopped) return
                this.#recordError('round-read', stats, '读取好友动态失败')
            }
            if (this.stopped) return
            trimMonitoredPosts(this.state, this.#options.monitorLimit)
            await this.#processPending(stats)
            if (this.stopped) return
            this.#lastRoundAt = this.#deps.now().toISOString()
            this.#lastRound = { ...stats }
            this.#setReport('ready', '等待下一轮')
            if (stats.incompleteSnapshots > 0) {
                this.#deps.logger.warn('错误：部分评论读取失败，等待下一轮重试')
            }
        } catch {
            if (this.stopped) return
            this.#recordError('round-read', stats, '本轮评论互动中断，等待下一轮重试', 'error')
            this.#lastRoundAt = this.#deps.now().toISOString()
            this.#lastRound = { ...stats }
            this.#setReport('failed', '轮询失败')
        }
    }

    async establishBaseline(): Promise<void> {
        if (this.stopped) return
        this.#setReport('baselining', '正在读取已有动态和评论')
        const next = createInteractionRuntimeState()
        let selfWatermark: FeedWatermark | null = null
        let step = '读取自身动态列表'
        let postId: string | undefined
        try {
            const now = this.#deps.now().getTime()
            if (this.#options.monitorLimit > 0) {
                const selfPosts = await this.#readLatestSelfPosts(
                    this.#options.monitorLimit
                )
                selfWatermark = createFeedWatermark(selfPosts, now)
                for (const post of selfPosts) {
                    if (this.stopped) return
                    postId = post.id
                    const monitored = createMonitoredPost(post, 'self', postTimestamp(post, now), false)
                    try {
                        step = '读取动态及评论'
                        const snapshot = await this.#readListedPost(post)
                        if (!snapshot) continue
                        baselineMonitoredPost(monitored, snapshot, now)
                    } catch (error) {
                        if (this.stopped) return
                        if (!(error instanceof QzoneRequestError) || error.context?.serviceCode === undefined) throw error
                        const endpoint = error.context.endpoint
                        if (!endpoint?.startsWith('post.detail.') && endpoint !== 'post.comments.album') throw error
                        this.#deps.logger.warn(`错误：${readFailure(step, error, postId)}`)
                    }
                    next.monitoredPosts.set(post.key, monitored)
                }
                postId = undefined
            }
            if (this.stopped) return
            if (this.#options.enableFriendPostComment) {
                step = '读取好友动态列表'
                const friendBaselineAt = this.#deps.now().getTime()
                const page = await this.#deps.listFeedPage({
                    scope: 'friends',
                    limit: FEED_PAGE_SIZE,
                    signal: this.#controller.signal
                })
                next.friendFeedWatermark = createFeedWatermark(
                    page.items,
                    friendBaselineAt
                )
            }
            step = '读取空间账号'
            const botId = this.#deps.getAccountId()
            if (!botId) {
                throw new Error('QQ 空间 Session 未提供当前账号 ID')
            }
            next.baseline = 'ready'
            next.baselineCompletedAt = this.#deps.now().getTime()
            for (const monitored of next.monitoredPosts.values()) {
                monitored.ignoreCommentsThrough = next.baselineCompletedAt
                monitored.baselineObservationPending = true
            }
            if (
                next.friendFeedWatermark !== null &&
                next.friendFeedWatermark.timestamp < next.baselineCompletedAt
            ) {
                next.friendFeedWatermark = {
                    timestamp: next.baselineCompletedAt,
                    keysAtTimestamp: new Set()
                }
            }
            if (this.stopped) return
            this.state = next
            this.#botId = botId
            this.#selfWatermark = selfWatermark
            this.#friendFeedCursor = undefined
            this.#friendFeedCandidateWatermark = null
            this.#lastError = null
            this.#setReport('ready', '启动基线已建立')
        } catch (error) {
            if (this.stopped) return
            this.#lastError = 'baseline'
            const message = `启动时${readFailure(step, error, postId)}`
            this.#setReport('failed', message)
            this.#deps.logger.error(`错误：${message}`)
        }
    }

    async #readLatestSelfPosts(limit: number): Promise<readonly QzonePost[]> {
        const posts = new Map<string, QzonePost>()
        let cursor: string | undefined
        for (let pageIndex = 0; pageIndex < FEED_PAGE_LIMIT && posts.size < limit; pageIndex++) {
            const page = await this.#deps.listFeedPage({
                scope: 'self',
                limit: Math.min(FEED_PAGE_SIZE, limit - posts.size),
                ...(cursor ? { cursor } : {}),
                signal: this.#controller.signal
            })
            for (const post of page.items) {
                posts.set(post.key, post)
                if (posts.size === limit) break
            }
            if (!page.nextCursor) break
            cursor = page.nextCursor
        }
        return [...posts.values()]
    }

    /** 列表与详情之间动态可被删除；其他读取错误由当前轮次处理。 */
    async #readListedPost(post: QzonePost): Promise<QzonePost | null> {
        try {
            return await this.#deps.getPost({ post, signal: this.#controller.signal })
        } catch (error) {
            if (error instanceof QzoneNotFoundError) return null
            throw error
        }
    }

    async #discoverMonitoredComments(
        stats: RoundStats
    ): Promise<void> {
        if (this.#options.monitorLimit === 0 || !this.#botId) return
        for (const [key, monitored] of this.state.monitoredPosts) {
            try {
                const snapshot = await this.#deps.getPost({
                    post: monitored.post,
                    signal: this.#controller.signal
                })
                if (this.stopped) return
                this.#collectComments(key, monitored, snapshot, stats)
            } catch (error) {
                if (this.stopped) return
                if (error instanceof QzoneNotFoundError) {
                    removeMonitoredPost(this.state, key)
                    if (this.#options.debug) this.#deps.logger.info('事件：目标动态不存在，已停止跟踪')
                    continue
                }
                this.#recordError('monitored-read', stats, readFailure('读取动态及评论', error, monitored.post.id))
            }
        }
    }

    async #discoverSelfPosts(
        stats: RoundStats
    ): Promise<void> {
        if (this.#options.monitorLimit === 0 || !this.#botId) return
        const posts = await this.#readLatestSelfPosts(
            this.#options.monitorLimit
        )
        const baselineAt =
            this.state.baselineCompletedAt ?? Number.MAX_SAFE_INTEGER
        for (const post of posts) {
            const key = post.key
            if (this.state.monitoredPosts.has(key) || (this.#selfWatermark && !isPostAfterWatermark(post, this.#selfWatermark))) continue
            if (postTimestamp(post, 0) <= baselineAt) continue
            const snapshot = await this.#readListedPost(post)
            if (this.stopped) return
            if (!snapshot) continue
            if (this.#monitorsDetail(snapshot.key)) continue
            const monitored = createMonitoredPost(
                post,
                'self',
                postTimestamp(post, this.#deps.now().getTime()),
                true
            )
            this.state.monitoredPosts.set(key, monitored)
            this.#collectComments(key, monitored, snapshot, stats)
        }
        if (this.#selfWatermark) this.#selfWatermark = advanceFeedWatermark(this.#selfWatermark, posts)
    }

    async #discoverFriendPosts(
        stats: RoundStats
    ): Promise<void> {
        if (!this.#options.enableFriendPostComment) return
        const watermark = this.state.friendFeedWatermark
        if (!watermark) throw new Error('好友动态 Feed 水位尚未建立')
        let cursor = this.#friendFeedCursor
        const visited = new Set<string>()
        let candidate = this.#friendFeedCandidateWatermark ?? watermark
        for (let round = 0; round < FEED_PAGE_LIMIT; round++) {
            if (cursor) visited.add(cursor)
            let page: FeedPage
            try {
                page = await this.#deps.listFeedPage({
                    scope: 'friends', limit: FEED_PAGE_SIZE, ...(cursor && { cursor }), signal: this.#controller.signal
                })
            } catch (error) {
                // SDK 的分页游标会被淘汰。重扫仍沿用已处理的动态键，直至到达上次水位。
                if (cursor && error instanceof QzoneValidationError) this.#friendFeedCursor = undefined
                throw error
            }
            candidate = advanceFeedWatermark(candidate, page.items)
            for (const post of page.items) {
                if (!isPostAfterWatermark(post, watermark)) continue
                if (this.#botId !== null && post.author.id === this.#botId) {
                    continue
                }
                if (
                    !isInteractionActorAllowed(
                        post.author.id,
                        this.#options.whitelistEnabled,
                        this.#options.allowIds
                    )
                ) {
                    continue
                }
                const key = post.key
                if (this.#friendScanKeys.has(key)) continue
                this.#friendScanKeys.add(key)
                if (
                    enqueueTrigger(
                        this.state,
                        createFriendPostTrigger(
                            post,
                            this.#deps.now().getTime()
                        )
                    )
                ) {
                    stats.discovered += 1
                }
            }
            const reachedOld = page.items.some((post) => {
                if (post.createdAt === null) return false
                const at = Date.parse(post.createdAt)
                return Number.isFinite(at) && at < watermark.timestamp
            })
            if (reachedOld || !page.nextCursor || page.items.length === 0) {
                this.state.friendFeedWatermark = candidate
                this.#friendScanKeys.clear()
                this.#friendFeedCursor = undefined
                this.#friendFeedCandidateWatermark = null
                return
            }
            if (visited.has(page.nextCursor)) {
                this.#friendFeedCursor = undefined
                this.#friendFeedCandidateWatermark = candidate
                this.#recordError('round-read', stats, '重复读取同一页好友动态，等待下一轮重试')
                return
            }
            cursor = page.nextCursor
            this.#friendFeedCursor = cursor
            this.#friendFeedCandidateWatermark = candidate
        }
        stats.feedPageLimitHits++
    }

    async #processPending(
        stats: RoundStats
    ): Promise<void> {
        const blockedPosts = new Set<string>()
        let persona: { persona: string; assistantLabel: string } | undefined
        for (const trigger of sortPendingTriggers(
            this.state.pendingTriggers.values()
        )) {
            if (this.stopped) return
            if (stats.writeAttempts >= this.#options.maxWritesPerRound) return
            if (!this.state.pendingTriggers.has(trigger.key)) continue
            if (blockedPosts.has(trigger.feedKey)) continue
            let post: QzonePost
            try {
                post = await this.#deps.getPost({
                    post: trigger.post,
                    signal: this.#controller.signal
                })
            } catch (error) {
                if (this.stopped) return
                if (error instanceof QzoneNotFoundError) {
                    removeMonitoredPost(this.state, trigger.feedKey)
                    continue
                }
                this.#recordError('detail-refresh', stats, '读取待处理动态失败，等待下一轮重试')
                continue
            }
            if (this.stopped) return
            if (trigger.kind === 'friend-post' && trigger.post.key !== post.key) {
                const scans = [this.#friendScanKeys, this.#friendFeedCandidateWatermark?.keysAtTimestamp,
                    this.state.friendFeedWatermark?.keysAtTimestamp]
                const alreadyScanned = scans.some(keys => keys?.has(post.key))
                for (const keys of scans) {
                    if (keys?.has(trigger.post.key)) keys.add(post.key)
                }
                if (alreadyScanned) {
                    this.state.pendingTriggers.delete(trigger.key)
                    continue
                }
            }
            trigger.post = post
            if (trigger.kind === 'friend-post' && this.#monitorsDetail(post.key)) {
                this.state.pendingTriggers.delete(trigger.key)
                continue
            }
            if (!post.commentsComplete) {
                stats.incompleteSnapshots += 1
                blockedPosts.add(trigger.feedKey)
                continue
            }
            const activeComment =
                trigger.commentKey === null
                    ? null
                    : findCommentByKey(post, trigger.commentKey)
            if (trigger.commentKey !== null && activeComment === null) {
                this.state.pendingTriggers.delete(trigger.key)
                continue
            }
            const actorId = activeComment?.author.id ?? post.author.id
            if (
                actorId === this.#botId ||
                !isInteractionActorAllowed(
                    actorId,
                    this.#options.whitelistEnabled,
                    this.#options.allowIds
                )
            ) {
                this.state.pendingTriggers.delete(trigger.key)
                continue
            }
            if (trigger.kind === 'friend-thread-reply') {
                const monitored = this.state.monitoredPosts.get(trigger.feedKey)
                if (!activeComment || !isCommentInBotThread(activeComment, monitored?.botThreadRoot)) {
                    this.state.pendingTriggers.delete(trigger.key)
                    continue
                }
            }
            if (!persona) {
                try { persona = await this.#deps.persona() }
                catch {
                    if (this.stopped) return
                    this.#recordError('persona', stats, '读取人设失败，等待下一轮重试')
                    return
                }
            }
            if (this.stopped) return
            let decision
            try {
                decision = await this.#deps.decide({ ...persona, detail: post, trigger, activeComment }, this.#controller.signal)
            } catch (error) {
                if (this.stopped) return
                if (error instanceof ModelError && (error.code === 'NO_MODEL' || error.code === 'NO_PROVIDER')) {
                    this.#recordError('model-unavailable', stats, '互动模型不可用，等待下一轮重试')
                    return
                }
                this.#recordError('model-decision', stats, '互动模型判断失败，等待下一轮重试')
                continue
            }
            if (this.stopped) return
            if (decision.action === 'skip') {
                stats.modelSkipped += 1
                this.state.pendingTriggers.delete(trigger.key)
                continue
            }
            stats.writeAttempts += 1
            const isComment = trigger.kind === 'friend-post'
            const action = isComment ? '评论' : '回复'
            let result: CommentMutationResult
            try {
                const request = { post, content: decision.content.trim(), signal: this.#controller.signal }
                result = isComment
                    ? await this.#deps.comment(request)
                    : await this.#deps.reply({ ...request, comment: activeComment! })
            } catch (error) {
                if (this.stopped) return
                this.state.pendingTriggers.delete(trigger.key)
                const kind = error instanceof QzoneWriteAuthError ? 'write-auth' : 'write'
                this.#recordError(kind, stats, `发送${action}失败`)
                continue
            }
            if (this.stopped) return
            this.state.pendingTriggers.delete(trigger.key)
            switch (result.outcome) {
                case 'verified':
                    stats.verified += 1
                    if (isComment) this.#deps.logger.info('事件：已在一条好友动态下发表评论')
                    else {
                        const owner = trigger.kind === 'self-comment' ? '自己的' : '好友的'
                        this.#deps.logger.info(`事件：已在${owner}动态下回复一条评论`)
                    }
                    break
                case 'already-applied':
                    stats.verified += 1
                    this.#deps.logger.info(`事件：${action}已存在`)
                    break
                case 'accepted':
                    stats.accepted += 1
                    this.#deps.logger.info(`事件：${action}已受理，结果待核实`)
                    break
                case 'unknown':
                    stats.unknown += 1
                    this.#deps.logger.warn(`错误：${action}发送结果未知`)
                    break
            }
            if (isComment) await this.#startFriendThread(trigger, result, stats)
            else await this.#refreshSeenAfterWrite(trigger, stats)
        }
    }

    async #startFriendThread(
        trigger: PendingTrigger,
        result: CommentMutationResult,
        stats: RoundStats
    ): Promise<void> {
        if (this.#options.monitorLimit === 0 || !this.#botId) return
        const reference = result.comment ?? result.reference
        if (!reference) return
        if ('kind' in reference && reference.kind !== 'comment') return
        const botThreadRoot =
            'author' in reference
                ? { id: reference.id, authorId: reference.author.id }
                : { id: reference.id, authorId: reference.authorId }
        if (botThreadRoot.authorId !== this.#botId) return
        const { post, feedKey } = trigger
        const monitored = createMonitoredPost(
            post,
            'friend',
            this.#deps.now().getTime(),
            false,
            botThreadRoot
        )
        baselineMonitoredPost(monitored, post, this.#deps.now().getTime())
        this.state.monitoredPosts.set(feedKey, monitored)
        trimMonitoredPosts(this.state, this.#options.monitorLimit)
        await this.#refreshSeenAfterWrite(trigger, stats)
    }

    async #refreshSeenAfterWrite(
        { post, feedKey }: PendingTrigger,
        stats: RoundStats
    ) {
        const monitored = this.state.monitoredPosts.get(feedKey)
        if (!monitored) return
        try {
            const refreshed = await this.#deps.getPost({
                post,
                signal: this.#controller.signal
            })
            if (this.stopped) return
            this.#collectComments(feedKey, monitored, refreshed, stats)
        } catch (error) {
            // 写入终态已经确定；刷新失败不得改变终态或触发重发。
            if (this.stopped) return
            if (error instanceof QzoneNotFoundError) {
                removeMonitoredPost(this.state, feedKey)
                return
            }
            this.#recordError('detail-refresh', stats, '读取最新评论失败，等待下一轮重试')
        }
    }

    #collectComments(feedKey: string, monitored: MonitoredPost, snapshot: QzonePost, stats: RoundStats) {
        if (!snapshot.commentsComplete) stats.incompleteSnapshots++
        const triggers = discoverCommentTriggers(monitored, snapshot, {
            feedKey, botId: this.#botId!, whitelistEnabled: this.#options.whitelistEnabled,
            allowIds: this.#options.allowIds, detectedAt: this.#deps.now().getTime()
        })
        for (const trigger of triggers) {
            if (enqueueTrigger(this.state, trigger)) stats.discovered++
        }
    }

    #monitorsDetail(key: string): boolean {
        for (const monitored of this.state.monitoredPosts.values()) {
            if (monitored.post.key === key) return true
        }
        return false
    }

    #recordError(kind: InteractionErrorKind, stats: RoundStats, message: string, level: 'warn' | 'error' = 'warn') {
        stats.errors += 1
        this.#lastError = kind
        this.#deps.logger[level](`错误：${message}`)
    }

    #setReport(
        phase: InteractionPhase,
        detail: string,
        currentRound?: InteractionRoundStats
    ): void {
        this.currentReport = {
            phase,
            detail,
            baselineCompletedAt:
                this.state.baselineCompletedAt === null
                    ? null
                    : new Date(this.state.baselineCompletedAt).toISOString(),
            roundStartedAt: this.#roundStartedAt,
            lastRoundAt: this.#lastRoundAt,
            monitoredPosts: this.state.monitoredPosts.size,
            monitorLimit: this.#options.monitorLimit,
            pendingTriggers: this.state.pendingTriggers.size,
            maxWritesPerRound: this.#options.maxWritesPerRound,
            round: currentRound ?? this.#lastRound,
            lastError: this.#lastError
        }
    }
}
