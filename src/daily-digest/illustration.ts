import type { Context } from 'cordis'
import { ModelError } from '@chatluna/ai'
import type { DrawService } from '@chatluna/draw'
import type { PublishImageInput } from 'qzone-sdk'
import { diaryImageMime } from '../journal/image.js'
import type { DiaryJournal } from '../journal/repository.js'
import { readMediaBlock } from '../publishing/media.js'
import { MediaReadError } from '../media.js'

interface IllustrationInput {
    draw: DrawService
    presetId: string
    id: string
    scene: string
    style: string
    signal: AbortSignal
}

export interface IllustrationResult {
    image?: PublishImageInput
    note: string
}

/** 正文已归档。插画失败时只返回原因，任务取消则停止后续发布。 */
export async function illustrateDiary(ctx: Context, journal: DiaryJournal,
    { draw, presetId, id, scene, style, signal }: IllustrationInput): Promise<IllustrationResult> {
    if (!scene) return { note: '写作模型未提供插画描述。' }
    try {
        const reference = await journal.getImage('reference', presetId)
        signal.throwIfAborted()
        const { images } = await draw.generate(drawingPrompt(scene, style, !!reference), {
            n: 1, signal,
            images: reference ? [{
                type: 'file', mediaType: reference.mime,
                data: { type: 'data', data: Buffer.from(reference.data).toString('base64') }
            }] : []
        })
        signal.throwIfAborted()
        const { data } = await readMediaBlock(ctx, images[0]!, 'image', signal)
        const mime = diaryImageMime(data)
        if (!mime) return { note: '绘图模型返回的图片无法读取。' }
        await journal.saveImage('illustration', id, mime, data)
        return { image: { data, name: `diary.${mime.slice(6)}` }, note: '' }
    } catch (error) {
        if (error instanceof MediaReadError) return { note: error.message }
        if (error instanceof ModelError) return { note: `绘制插画失败（${error.failure.code}）。` }
        return { note: '生成或保存日记插画失败。' }
    }
}

function drawingPrompt(scene: string, style: string, hasReference: boolean) {
    return [
        hasReference && '图片 1 仅供日记作者出镜时参考外貌。保留其面部特征、发型和发色，按场景重新设计动作和构图。不要给纯景物画面添加人物。',
        scene, style.trim(),
        '绘制一幅完整的日记插画，不添加文字、对白或水印。'
    ].filter(Boolean).join('\n\n')
}
