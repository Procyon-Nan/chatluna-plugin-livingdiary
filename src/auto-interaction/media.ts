import type { Context } from 'cordis'
import type {} from '@chatluna/ai-runtime'
import { ModelError, sanitizeErrorMessage, type ChatBlock, type ChatFileBlock } from '@chatluna/ai'
import type { QzoneMedia, QzoneShareCard } from 'qzone-sdk'
import { MediaReadError, type MediaReadPolicy } from '../media.js'
import { asFile, downloadImage, isQzoneImageUrl } from '../qzone/media-file.js'
import { callModel } from '../model.js'
import { previewGif } from './gif.js'

const maxTotalBytes = 45 * 1024 * 1024
const visionRole = '@vision'

export interface PreparedInteractionMedia {
    lines: string[]
    imageParts: ChatFileBlock[]
    readable: ReadonlySet<string>
    read(ids: string[]): Promise<ChatBlock[]>
}

function metadata(media: QzoneMedia, id: string) {
    const fields = [`media_id=${id}`, `kind=${media.kind}`]
    if (media.name) fields.push(`name=${media.name}`)
    if (media.mimeType) fields.push(`declared_mime=${media.mimeType}`)
    if (media.size !== undefined) fields.push(`size=${media.size}`)
    if ('width' in media && media.width !== undefined) fields.push(`width=${media.width}`)
    if ('height' in media && media.height !== undefined) fields.push(`height=${media.height}`)
    if ('durationMs' in media && media.durationMs !== undefined) fields.push(`durationMs=${media.durationMs}`)
    return fields.join(' ')
}

async function imageReader(ctx: Context, model: string, signal: AbortSignal) {
    if ((await ctx.ai.caps<'chat'>(model, signal)).image) return 'direct'
    try {
        if ((await ctx.ai.caps<'chat'>(visionRole, signal)).image) return 'vision'
    } catch {
        // 未配置可选的 @vision 时，只提供媒体元数据。
        signal.throwIfAborted()
    }
}

async function readImage(ctx: Context, id: string, url: URL, policy: MediaReadPolicy, signal: AbortSignal) {
    const { bytes, mime } = await downloadImage(url, signal, policy)
    if (mime !== 'image/gif') {
        return { file: await asFile(ctx, id, bytes, mime, signal), mime, note: '' }
    }
    const preview = await previewGif(bytes, signal).catch(error => {
        signal.throwIfAborted()
        ctx.logger.warn('评论互动：%s GIF 预览失败，%s', id, sanitizeErrorMessage(error.message))
        throw new MediaReadError('GIF 预览失败。')
    })
    const file = await asFile(ctx, id, preview.bytes, 'image/jpeg', signal)
    const { frames } = preview
    const note = frames ? ` 按阅读顺序展示 ${frames.sampled}/${frames.total} 帧。` : ''
    return { file, mime, note }
}

async function describeImage(ctx: Context, label: string, file: ChatFileBlock, signal: AbortSignal) {
    const result = await callModel(ctx, {
        model: visionRole,
        purpose: 'livingdiary.interaction.media',
        cache: false,
        system: '说明图片中可见的内容和文字。若为动画拼图，按阅读顺序说明画面变化。只描述观察到的内容。',
        messages: [{ role: 'user', content: [{ type: 'text', text: label }, file] }]
    }, signal).catch(error => {
        signal.throwIfAborted()
        ctx.logger.warn('评论互动：%s 读图失败，%s', visionRole, ModelError.from(error).failure.code)
        throw new MediaReadError('读图模型调用失败。')
    })
    const text = result.text.trim()
    if (!text) throw new MediaReadError('读图模型没有返回描述。')
    return text
}

/** 只在当前动态内用 M 编号读取图片；给模型的内容不携带 QQ 下载地址。 */
export async function prepareInteractionMedia(ctx: Context, media: readonly QzoneMedia[], model: string,
    signal: AbortSignal, share?: QzoneShareCard): Promise<PreparedInteractionMedia> {
    signal.throwIfAborted()
    const sources: readonly QzoneMedia[] = share?.previewUrl
        ? [...media, { kind: 'image', url: share.previewUrl }]
        : media
    const imageParts: ChatFileBlock[] = []
    const lines: string[] = []
    const images = new Map<string, { url: URL; description?: string }>()
    let imageCount = 0
    const policy = { remainingBytes: maxTotalBytes, allowUrl: isQzoneImageUrl }
    const reader = sources.some(item => item.kind === 'image') ? await imageReader(ctx, model, signal) : undefined
    for (const [index, item] of sources.entries()) {
        signal.throwIfAborted()
        const id = `M${index + 1}`
        const description = metadata(item, id) + (index === media.length ? ' 来源=分享封面' : '')
        if (item.kind !== 'image') {
            lines.push(`${description} status=metadata-only`)
            continue
        }
        if (++imageCount > 9) {
            lines.push(`${description} status=unresolved:image-count-limit`)
            continue
        }
        if (!reader) {
            lines.push(`${description} status=unresolved:no-image-reader`)
            continue
        }

        const url = URL.parse(item.url)
        if (!url || !isQzoneImageUrl(url)) {
            lines.push(`${description} status=unresolved:unsupported-image-host`)
            continue
        }
        if (reader === 'vision') {
            lines.push(`${description} status=tool-readable`)
            images.set(id, { url })
            continue
        }
        try {
            const { file, mime, note } = await readImage(ctx, id, url, policy, signal)
            imageParts.push(file)
            lines.push(`${description} actual_mime=${mime} status=attached${note}`)
        } catch (error) {
            signal.throwIfAborted()
            lines.push(`${description} status=unresolved:${mediaError(error)}`)
        }
    }

    async function read(ids: string[]) {
        const parts: ChatBlock[] = []
        for (const id of ids) {
            signal.throwIfAborted()
            const image = images.get(id)!
            if (image.description === undefined) {
                try {
                    const { file, note } = await readImage(ctx, id, image.url, policy, signal)
                    image.description = await describeImage(ctx, id + note, file, signal)
                } catch (error) {
                    signal.throwIfAborted()
                    image.description = `读取失败，${mediaError(error)}请按未解析处理。`
                }
            }
            parts.push({ type: 'text', text: `${id}：${image.description}` })
        }
        return parts
    }
    return { lines, imageParts, readable: new Set(images.keys()), read }
}

function mediaError(error: unknown) {
    return error instanceof MediaReadError ? error.message : '图片无法解析。'
}
