import type { Context } from 'cordis'
import { ApiError, handler, type RouteRequest } from '@chatluna/server'
import type {} from '@chatluna/preset'
import { diaryImageMime } from './image.js'
import type { DiaryJournal } from './repository.js'
import { REFERENCE_MAX_BYTES } from './webui.js'

async function readReference(req: RouteRequest, headers: Headers) {
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of req.body!.values({ preventCancel: true })) {
        size += chunk.byteLength
        if (size > REFERENCE_MAX_BYTES) {
            // 超限时不复用上传尚未结束的连接，让客户端先收到错误响应。
            headers.set('connection', 'close')
            throw new ApiError('INVALID_ARGUMENT', '人物参考图不能超过 15 MiB。', 'size')
        }
        chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks, size)
    const mime = diaryImageMime(bytes)
    if (!mime) throw new ApiError('INVALID_ARGUMENT', '请上传 PNG、JPEG 或 WebP 图片。', 'format')
    return { mime, bytes }
}

export function registerDiaryImages(ctx: Context, journal: DiaryJournal, apiPath: string) {
    const base = `${apiPath}/livingdiary`
    const ownerId = (req: RouteRequest) => {
        ctx.chatluna_server.authenticate(req)
        const id = req.query.get('id')
        if (!id) throw new ApiError('INVALID_ARGUMENT', '缺少预设或日记 ID。')
        return id
    }
    for (const kind of ['reference', 'illustration'] as const) {
        ctx.server.get(`${base}/${kind}`, handler(async (req, res) => {
            const image = await journal.getImage(kind, ownerId(req))
            res.headers.set('cache-control', 'private, no-store')
            if (!image) {
                res.status = 204
                return
            }
            res.headers.set('content-type', image.mime)
            res.headers.set('x-content-type-options', 'nosniff')
            res.bytes(new Uint8Array(image.data))
        }, ctx))
    }
    ctx.server.post(`${base}/reference`, handler(async (req, res) => {
        const id = ownerId(req)
        if (!ctx.presets.get(id)) throw new ApiError('NOT_FOUND', '找不到对应的空间预设。')
        const { mime, bytes } = await readReference(req, res.headers)
        await journal.saveImage('reference', id, mime, bytes)
        res.status = 204
    }, ctx))
    ctx.server.delete(`${base}/reference`, handler(async (req, res) => {
        await journal.removeReference(ownerId(req))
        res.status = 204
    }, ctx))
}
