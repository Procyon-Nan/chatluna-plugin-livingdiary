import type { Context } from 'cordis'
import { sanitizeErrorMessage, type ChatFileBlock } from '@chatluna/ai'
import type {} from '@chatluna/storage-files'
import { downloadMediaBytes, MediaReadError, type MediaReadPolicy } from '../media.js'
import { previewGif } from './gif.js'

const maxImageBytes = 15 * 1024 * 1024
const maxVideoBytes = 32 * 1024 * 1024

export function isQzoneImageUrl(url: URL) {
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.port) return false
    // QQ 空间照片列表使用 photo.store.qq.com，详情与缩略图使用 qpic.cn。
    return ['qpic.cn', 'photo.store.qq.com'].some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))
}

export async function readImage(ctx: Context, id: string, url: URL, signal: AbortSignal,
    policy: MediaReadPolicy = { remainingBytes: maxImageBytes, allowUrl: isQzoneImageUrl }) {
    const bytes = await downloadMediaBytes(url, 'image', maxImageBytes, signal, policy)
    const head = bytes.subarray(0, 12)
    let mime: string
    if (head.subarray(0, 3).toString('hex') === 'ffd8ff') mime = 'image/jpeg'
    else if (head.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mime = 'image/png'
    else if (['GIF87a', 'GIF89a'].includes(head.toString('ascii', 0, 6))) mime = 'image/gif'
    else if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') mime = 'image/webp'
    else throw new MediaReadError('图片格式不受支持。')
    if (mime !== 'image/gif') {
        return { file: await asFile(ctx, id, bytes, mime, signal), mime, note: '' }
    }

    // ChatLuna 的请求格式转换只保留单帧，先生成拼图供主模型和 @vision 读取。
    const preview = await previewGif(bytes, signal).catch(error => {
        signal.throwIfAborted()
        ctx.logger.warn('空间媒体：%s GIF 预览失败，%s', id, sanitizeErrorMessage(error.message))
        throw new MediaReadError('GIF 预览失败。')
    })
    const file = await asFile(ctx, id, preview.bytes, 'image/jpeg', signal)
    const { frames } = preview
    const note = frames ? ` GIF 拼图，按阅读顺序展示 ${frames.sampled}/${frames.total} 帧。` : ''
    return { file, mime, note }
}

export async function readVideo(ctx: Context, id: string, url: URL, signal: AbortSignal) {
    const bytes = await downloadMediaBytes(url, 'video', maxVideoBytes, signal, {
        remainingBytes: maxVideoBytes,
        allowUrl: url => ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.port &&
            (url.hostname === 'photovideo.photo.qq.com' || url.hostname.endsWith('.video.qq.com') || url.hostname.endsWith('.tc.qq.com'))
    })
    // 与 SDK 的 MP4 输入一致，避免将同样以 ftyp 开头的 AVIF、HEIC 作为视频送入模型。
    if (bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp' ||
        bytes.readUInt32BE(0) < 16 || bytes.readUInt32BE(0) > bytes.length ||
        !/^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(bytes.toString('ascii', 8, 12))) {
        throw new MediaReadError('空间返回的文件缺少有效的 MP4 文件头。')
    }
    return { file: await asFile(ctx, id, bytes, 'video/mp4', signal), note: '' }
}

async function asFile(ctx: Context, id: string, bytes: Buffer, mime: string, signal: AbortSignal): Promise<ChatFileBlock> {
    const filename = `${id}.${mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1]}`
    const file = { type: 'file' as const, filename, mediaType: mime, fileSize: bytes.length }
    const storage = ctx.get('chatluna_storage')
    if (storage) {
        try {
            const stored = await storage.createTempFile(bytes, filename, { mimeType: mime, expireHours: 1 })
            signal.throwIfAborted()
            return { ...file, data: { type: 'reference', reference: `storage://${stored.id}` } }
        } catch {
            signal.throwIfAborted()
        }
    }
    return { ...file, data: { type: 'data', data: bytes.toString('base64') } }
}
