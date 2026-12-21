import { imageSize } from 'image-size'

/** 用户上传和绘图返回的媒体类型都以文件本身为准。 */
export function diaryImageMime(bytes: Uint8Array) {
    try {
        const { width, height, type } = imageSize(bytes)
        if (!width || !height) return
        if (type === 'jpg') return 'image/jpeg'
        if (type === 'png' || type === 'webp') return `image/${type}`
    } catch {
        // 无法解析的文件与不支持的图片格式由入口统一提示。
    }
}
