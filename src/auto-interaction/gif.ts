import { fork } from 'node:child_process'

interface Preview {
    bytes?: Uint8Array
    frames?: { sampled: number; total: number }
    error?: string
}

/** 复用 ChatLuna 的动画预览：等距取至多四帧（含首尾），拼成单张 JPEG。 */
export async function previewGif(buffer: Buffer, signal: AbortSignal) {
    signal.throwIfAborted()
    const child = fork(new URL(import.meta.resolve('@chatluna/transform-image/worker')), {
        execArgv: [], serialization: 'advanced', signal, timeout: 30_000
    })
    try {
        const preview = await new Promise<Preview>((resolve, reject) => {
            child.once('message', resolve)
            child.once('error', reject)
            child.once('exit', () => reject(new Error('动画预览子进程在返回结果前已退出。')))
            child.send({ id: 1, buffer, frames: 4, portable: false,
                options: { maxSide: 1024, minBytes: 0, quality: 80 } })
        })
        if (!preview.bytes) throw new Error(preview.error ?? '动画预览生成失败。')
        return { bytes: Buffer.from(preview.bytes), frames: preview.frames }
    } finally {
        child.kill()
    }
}
