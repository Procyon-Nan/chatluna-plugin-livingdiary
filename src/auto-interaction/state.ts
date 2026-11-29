import type {
    CommentReference,
    QzoneComment,
    QzonePost
} from 'qzone-sdk'

export type InteractionTriggerKind =
    'friend-thread-reply' | 'self-comment' | 'friend-post'

export interface PendingTrigger {
    readonly key: string
    /** 发现动态时的列表键；详情补齐上传批次后仍用于索引监控和队列。 */
    readonly feedKey: string
    readonly kind: InteractionTriggerKind
    post: QzonePost
    readonly commentKey: string | null
    readonly occurredAt: number | null
    readonly detectedAt: number
}

export interface MonitoredPost {
    post: QzonePost
    readonly owner: 'self' | 'friend'
    activityAt: number
    baselineReady: boolean
    botThreadRoot: CommentReference | null
    /** 启动评论基线的截止时间；延后取得完整详情时，以恢复时刻为准。 */
    ignoreCommentsThrough: number | null
    /** 首个基线后完整快照中，无时间节点也按历史处理；完成后解除。 */
    baselineObservationPending: boolean
    readonly seenComments: Set<string>
}

export interface FeedWatermark {
    readonly timestamp: number
    readonly keysAtTimestamp: Set<string>
}

export interface InteractionRuntimeState {
    baseline: 'pending' | 'ready'
    baselineCompletedAt: number | null
    friendFeedWatermark: FeedWatermark | null
    readonly monitoredPosts: Map<string, MonitoredPost>
    readonly pendingTriggers: Map<string, PendingTrigger>
}

const timestampOf = (value: string | null): number | null => {
    if (value === null) return null
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
}

export function commentKey(comment: QzoneComment): string {
    return [
        comment.kind,
        comment.threadRoot?.authorId ?? '-',
        comment.threadRoot?.id ?? '-',
        comment.author.id,
        comment.id
    ].join(':')
}

export function createInteractionRuntimeState(): InteractionRuntimeState {
    return {
        baseline: 'pending',
        baselineCompletedAt: null,
        friendFeedWatermark: null,
        monitoredPosts: new Map(),
        pendingTriggers: new Map()
    }
}

export function normalizeInteractionAllowList(values: readonly string[]): {
    readonly ids: ReadonlySet<string>
    readonly invalidCount: number
} {
    const ids = new Set<string>()
    let invalidCount = 0
    for (const value of values) {
        const normalized = value.trim()
        if (!/^\d+$/u.test(normalized)) {
            invalidCount += 1
            continue
        }
        ids.add(normalized)
    }
    return { ids, invalidCount }
}

export function isInteractionActorAllowed(
    actorId: string,
    whitelistEnabled: boolean,
    allowIds: ReadonlySet<string>
): boolean {
    return !whitelistEnabled || allowIds.has(actorId)
}

export function createMonitoredPost(
    post: QzonePost,
    owner: 'self' | 'friend',
    activityAt: number,
    baselineReady: boolean,
    botThreadRoot: CommentReference | null = null
): MonitoredPost {
    return {
        post,
        owner,
        activityAt,
        baselineReady,
        botThreadRoot,
        ignoreCommentsThrough: null,
        baselineObservationPending: false,
        seenComments: new Set()
    }
}

export function baselineMonitoredPost(
    monitored: MonitoredPost,
    post: QzonePost,
    detectedAt: number
): void {
    monitored.post = post
    if (!post.commentsComplete) return
    monitored.seenComments.clear()
    monitored.activityAt = Math.max(monitored.activityAt, timestampOf(post.createdAt) ?? detectedAt)
    for (const comment of post.comments) {
        monitored.seenComments.add(commentKey(comment))
        monitored.activityAt = Math.max(monitored.activityAt, timestampOf(comment.createdAt) ?? detectedAt)
    }
    monitored.baselineReady = true
    if (monitored.baselineObservationPending) monitored.ignoreCommentsThrough = detectedAt
    monitored.baselineObservationPending = false
}

export interface DiscoverCommentsOptions {
    readonly feedKey: string
    readonly botId: string
    readonly whitelistEnabled: boolean
    readonly allowIds: ReadonlySet<string>
    readonly detectedAt: number
}

/**
 * 从完整详情中发现新增评论。新节点先写 seen，再决定是否生成触发，确保
 * Bot、自名单外用户和无关线程不会在后续轮次重复判定。
 */
export function discoverCommentTriggers(
    monitored: MonitoredPost,
    post: QzonePost,
    options: DiscoverCommentsOptions
): readonly PendingTrigger[] {
    if (!monitored.baselineReady) {
        baselineMonitoredPost(monitored, post, options.detectedAt)
        return []
    }
    monitored.post = post
    if (!post.commentsComplete) return []

    const triggers: PendingTrigger[] = []
    const ignoreThrough = monitored.ignoreCommentsThrough
    const ignoreUndated = monitored.baselineObservationPending
    for (const comment of post.comments) {
        const nodeKey = commentKey(comment)
        if (monitored.seenComments.has(nodeKey)) continue
        monitored.seenComments.add(nodeKey)
        const occurredAt = timestampOf(comment.createdAt)
        monitored.activityAt = Math.max(
            monitored.activityAt,
            occurredAt ?? options.detectedAt
        )
        if (
            ignoreThrough !== null &&
            (occurredAt === null ? ignoreUndated : occurredAt <= ignoreThrough)
        ) {
            continue
        }
        if (comment.author.id === options.botId) continue
        if (
            !isInteractionActorAllowed(
                comment.author.id,
                options.whitelistEnabled,
                options.allowIds
            )
        ) {
            continue
        }
        const kind: InteractionTriggerKind =
            monitored.owner === 'self' ? 'self-comment' : 'friend-thread-reply'
        if (monitored.owner === 'friend' && !isCommentInBotThread(comment, monitored.botThreadRoot)) {
            continue
        }
        triggers.push({
            key: `${kind}:${options.feedKey}:${nodeKey}`,
            feedKey: options.feedKey,
            kind,
            post,
            commentKey: nodeKey,
            occurredAt,
            detectedAt: options.detectedAt
        })
    }
    monitored.baselineObservationPending = false
    return triggers
}

export function createFriendPostTrigger(
    post: QzonePost,
    detectedAt: number
): PendingTrigger {
    return {
        key: `friend-post:${post.key}`,
        feedKey: post.key,
        kind: 'friend-post',
        post,
        commentKey: null,
        occurredAt: timestampOf(post.createdAt),
        detectedAt
    }
}

export function enqueueTrigger(
    state: InteractionRuntimeState,
    trigger: PendingTrigger
): boolean {
    if (state.pendingTriggers.has(trigger.key)) {
        return false
    }
    state.pendingTriggers.set(trigger.key, trigger)
    return true
}

const triggerPriority: Record<InteractionTriggerKind, number> = {
    'friend-thread-reply': 0,
    'self-comment': 1,
    'friend-post': 2
}

export function sortPendingTriggers(
    values: Iterable<PendingTrigger>
): PendingTrigger[] {
    return [...values].sort((left, right) => {
        const priority =
            triggerPriority[left.kind] - triggerPriority[right.kind]
        if (priority !== 0) return priority
        const leftAt = left.occurredAt ?? left.detectedAt
        const rightAt = right.occurredAt ?? right.detectedAt
        return leftAt - rightAt || left.key.localeCompare(right.key)
    })
}

export function removeMonitoredPost(
    state: InteractionRuntimeState,
    key: string
): void {
    state.monitoredPosts.delete(key)
    for (const [triggerId, trigger] of state.pendingTriggers) {
        if (trigger.feedKey === key) {
            state.pendingTriggers.delete(triggerId)
        }
    }
}

export function trimMonitoredPosts(
    state: InteractionRuntimeState,
    limit: number
): void {
    if (state.monitoredPosts.size <= limit) return
    const ranked = [...state.monitoredPosts.entries()].sort(
        ([leftKey, left], [rightKey, right]) =>
            right.activityAt - left.activityAt || leftKey.localeCompare(rightKey)
    )
    for (const [key] of ranked.slice(limit)) {
        removeMonitoredPost(state, key)
    }
}

export function findCommentByKey(
    detail: QzonePost,
    expectedKey: string
): QzoneComment | null {
    return (
        detail.comments.find(
            (comment) => commentKey(comment) === expectedKey
        ) ?? null
    )
}

export function createFeedWatermark(
    posts: readonly QzonePost[],
    fallbackTimestamp: number
): FeedWatermark {
    const valid = posts
        .map((post) => ({
            key: post.key,
            at: timestampOf(post.createdAt)
        }))
        .filter((item): item is { key: string; at: number } => item.at !== null)
    const timestamp =
        valid.length === 0
            ? fallbackTimestamp
            : Math.max(...valid.map((item) => item.at))
    return {
        timestamp,
        keysAtTimestamp: new Set(
            valid
                .filter((item) => item.at === timestamp)
                .map((item) => item.key)
        )
    }
}

export function advanceFeedWatermark(
    current: FeedWatermark,
    posts: readonly QzonePost[]
): FeedWatermark {
    const next = createFeedWatermark(posts, current.timestamp)
    if (next.timestamp < current.timestamp) return current
    if (next.timestamp > current.timestamp) return next
    return {
        timestamp: current.timestamp,
        keysAtTimestamp: new Set([
            ...current.keysAtTimestamp,
            ...next.keysAtTimestamp
        ])
    }
}

export function isPostAfterWatermark(
    post: QzonePost,
    watermark: FeedWatermark
): boolean {
    const at = timestampOf(post.createdAt)
    if (at === null || at < watermark.timestamp) return false
    return (
        at > watermark.timestamp ||
        !watermark.keysAtTimestamp.has(post.key)
    )
}

export function isCommentInBotThread(
    comment: QzoneComment,
    threadRoot: CommentReference | null | undefined
): boolean {
    return (
        comment.kind === 'reply' &&
        threadRoot != null &&
        comment.threadRoot?.id === threadRoot.id &&
        comment.threadRoot.authorId === threadRoot.authorId
    )
}
