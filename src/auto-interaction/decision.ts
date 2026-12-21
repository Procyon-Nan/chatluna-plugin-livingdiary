import type { JsonValue, ToolSpec } from '@chatluna/ai'

export const interactionToolName = 'submit_qzone_interaction'
export const mediaToolName = 'read_qzone_media'
export type InteractionDecision =
    | { action: 'skip' }
    | { action: 'like' }
    | { action: 'publish' | 'like_and_publish'; content: string }

export type InteractionAction = InteractionDecision['action']

export function decisionTool(actions: readonly InteractionAction[]): ToolSpec {
    return {
        name: interactionToolName,
        description: '提交此次空间互动的最终决定。',
        parameters: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: [...actions] },
                ...(actions.includes('publish') && {
                    content: { type: 'string', description: '评论或回复时填写完整正文。' }
                })
            },
            required: ['action']
        }
    }
}

export const mediaTool: ToolSpec = {
    name: mediaToolName,
    description: '按当前动态内的媒体编号读取标为 tool-readable 的图片。',
    parameters: { type: 'object', properties: { mediaIds: {
        type: 'array', items: { type: 'string' }, description: '1 至 9 个不同的可读取媒体编号，例如 M1、M2。'
    } }, required: ['mediaIds'] }
}

export function parseDecision(input: JsonValue, actions: readonly InteractionAction[]): InteractionDecision {
    const data = input && typeof input === 'object' && !Array.isArray(input) ? input : null
    const action = actions.find(value => value === data?.action)
    if (!action) throw new Error(`action 只能选择 ${actions.join('、')}。`)
    if (action === 'skip' || action === 'like') return { action }
    if (typeof data?.content !== 'string' || !data.content.trim()) {
        throw new Error('评论或回复时 content 必须为非空正文。')
    }
    return { action, content: data.content.trim() }
}

export function parseMediaIds(input: JsonValue, readable: ReadonlySet<string>): string[] {
    const ids = input && typeof input === 'object' && !Array.isArray(input) ? input.mediaIds : undefined
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 9 || new Set(ids).size !== ids.length ||
        !ids.every((id): id is string => typeof id === 'string' && readable.has(id))) {
        throw new Error('mediaIds 只能包含当前动态列为可读取的媒体编号，限 1 至 9 个且不能重复。')
    }
    return ids
}
