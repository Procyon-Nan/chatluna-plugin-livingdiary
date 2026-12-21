import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from 'cordis'
import { callModel } from '../model.js'
import type { ChatSpecMessage, ChatToolCallBlock } from '@chatluna/ai'
import { digestToolName, type buildDigestPrompts } from './prompt.js'

export type DigestDecision = { action: 'skip' } | { action: 'publish'; content: string; illustration: string }

function decisionOf(calls: readonly ChatToolCallBlock[]): DigestDecision {
    if (calls.length !== 1 || calls[0].toolName !== digestToolName) {
        throw new Error(`必须且只能调用 ${digestToolName} 一次。`)
    }
    let input = calls[0].input
    if (typeof input === 'string') {
        try { input = JSON.parse(input) }
        catch { throw new Error('工具参数不是有效的 JSON 对象。') }
    }
    if (input && typeof input === 'object' && !Array.isArray(input)) {
        if (input.action === 'skip') return { action: 'skip' }
        if (input.action === 'publish' && typeof input.content === 'string' && input.content.trim()) {
            const illustration = typeof input.illustration === 'string' ? input.illustration.trim() : ''
            return { action: 'publish', content: input.content, illustration }
        }
    }
    throw new Error('action 必须为 skip 或 publish；publish 时 content 必须为非空正文。')
}

function correction(calls: readonly ChatToolCallBlock[], reason: string): ChatSpecMessage[] {
    const text = `结构化结果无效：${reason} 请完整修正参数，不要在普通文本中输出结果。`
    if (!calls.length) return [{ role: 'user', content: [{ type: 'text', text }] }]
    return [
        { role: 'assistant', content: calls },
        { role: 'tool', content: calls.map(call => ({
            type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: { type: 'text', value: text }
        })) }
    ]
}

/** 提供方异常正文可能包含请求信息；保留类型与错误码供定位。 */
function modelFailure(error: unknown): string {
    if (!(error instanceof Error)) return '模型调用失败'
    const name = /^[\w.-]+$/.test(error.name) ? error.name : 'Error'
    const code = 'code' in error ? error.code : undefined
    return typeof code === 'string' && /^[A-Z0-9_-]+$/.test(code) ? `${name}（${code}）` : name
}

/** 结果工具只描述决定，不执行发布；网络和结构化结果错误共用七次预算。 */
export async function decideDigest(ctx: Context, model: string, prompts: ReturnType<typeof buildDigestPrompts>,
    signal: AbortSignal, debug: boolean, wait: (ms: number, signal: AbortSignal) => Promise<void> =
        (ms, signal) => delay(ms, undefined, { signal })): Promise<DigestDecision> {
    const task: ChatSpecMessage = { role: 'user', content: [{ type: 'text', text: prompts.inputPrompt }] }
    let feedback: ChatSpecMessage[] = []
    let lastReason = '模型调用失败'
    for (let attempt = 1; attempt <= 7; attempt++) {
        signal.throwIfAborted()
        try {
            const messages = [task, ...feedback]
            if (debug) ctx.logger.info('每日日记：模型输入（%s，第 %d 次）\n%s', model, attempt, JSON.stringify({ system: prompts.systemPrompt, messages }))
            const result = await callModel(ctx, { model, system: prompts.systemPrompt, messages,
                toolSpecs: [prompts.tool], toolChoice: 'required', purpose: 'livingdiary.digest', cache: false }, signal)
            if (debug) ctx.logger.info('每日日记：模型响应（%s，第 %d 次）\n%s', model, attempt, JSON.stringify(result.content))
            try {
                return decisionOf(result.toolCalls)
            } catch (error) {
                lastReason = (error as Error).message
                feedback = correction(result.toolCalls, lastReason)
            }
        } catch (error) {
            signal.throwIfAborted()
            lastReason = modelFailure(error)
            if (debug) ctx.logger.warn('每日日记：模型调用失败（%s，第 %d 次）：%s', model, attempt, lastReason)
        }
        if (attempt < 7) await wait(5000, signal)
    }
    throw new Error(`模型生成失败（共尝试 7 次）：${lastReason}`)
}
