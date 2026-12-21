export class InteractionReport {
    status = '未启用'
    skipped = 0
    writes = { like: 0, comment: 0, reply: 0 }
    alreadyLiked = 0
    verified = 0
    accepted = 0
    unknown = 0
    errors = 0
    lastError = ''

    fail(reason: string) {
        this.errors++
        this.lastError = reason
    }
}

export function formatInteractionLine(report: InteractionReport | null): string {
    if (!report) return 'QQ 空间互动：未运行'
    const parts = [`QQ 空间互动：${report.status}`]
    const { like, comment, reply } = report.writes
    if (like || comment || reply || report.skipped) {
        parts.push(`本次运行尝试点赞 ${like}、评论 ${comment}、回复 ${reply}，跳过 ${report.skipped}`)
        parts.push(`已确认 ${report.verified}，已受理 ${report.accepted}，待核对 ${report.unknown}`)
        if (report.alreadyLiked) parts.push(`另有 ${report.alreadyLiked} 条已点过赞，未重复写入`)
    }
    if (report.errors) parts.push(`错误 ${report.errors}，最近一次为${report.lastError}`)
    return parts.join('。')
}
