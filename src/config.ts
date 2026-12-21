import { modelAddressSchema, Schema } from '@chatluna/schema'
import type { Context } from 'cordis'
import type {} from '@chatluna/preset'
import type {} from '@chatluna/ui-schema-registry'

export interface Config {
    platform: 'auto' | 'onebot' | 'milky'
    selfId?: string
    feedsDefaultLimit: number
    enablePublishTool: boolean
    rebindMinIntervalSeconds: number
    rebindBackoffSeconds: number
    rebindMaxConsecutiveFailures: number
    personaPresetId: string
    mainModel: string
    subModel: string
    enableDailyDigest: boolean
    enableDiaryIllustration: boolean
    diaryIllustrationStyle: string
    publishDiaryToQzone: boolean
    digestTime: string
    digestMemoryLimit: number
    debug: boolean
    enableFriendPostComment: boolean
    enableFriendPostLike: boolean
    enableCommentReply: boolean
    enableInteractionWhitelist: boolean
    interactionAllowUserIds: string[]
}

const personaSelector = 'livingdiary-persona'
export const FEEDS_LIMIT_MAX = 10

export function registerPersonaSelector(ctx: Context) {
    ctx.schemas.define(personaSelector, () => Schema.union(ctx.presets.list()
        .filter(preset => preset.status !== 'error' && (preset.kind === 'chat' || preset.kind === 'character'))
        .map(preset => Schema.const(preset.id).description(preset.name))))
    ctx.on('presets/change', () => ctx.schemas.invalidate(personaSelector))
}

const account = Schema.object({
    platform: Schema.union(['auto', 'onebot', 'milky']).default('auto')
        .description('获取 QQ 空间登录态的协议。自动选择时优先使用在线的 OneBot 机器人。'),
    selfId: Schema.string().description('绑定的机器人 QQ 号；留空时自动选择在线机器人。'),
    feedsDefaultLimit: Schema.natural().min(1).max(FEEDS_LIMIT_MAX).default(5)
        .description('默认读取的空间动态条数。'),
    enablePublishTool: Schema.boolean().default(true).description('允许在对话中调用发布工具。'),
    rebindMinIntervalSeconds: Schema.number().min(0).default(60).description('两次续绑的最短间隔（秒）。'),
    rebindBackoffSeconds: Schema.number().min(0).default(60).description('续绑失败后的基础等待时间（秒）。'),
    rebindMaxConsecutiveFailures: Schema.number().min(1).step(1).default(3)
        .description('连续续绑失败达到此次数后停止自动续绑，重载插件后恢复。')
}).description('空间账号与命令')

const models = Schema.object({
    personaPresetId: Schema.string().role('dynamic', { name: personaSelector }).default('')
        .description('空间日记与空间互动共用的人设，也是日记的记忆来源。'),
    mainModel: modelAddressSchema({ description: '撰写日记的模型。', modality: 'chat', roles: true, default: '' }),
    subModel: modelAddressSchema({ description: '决定是否点赞、评论或回复并撰写正文的模型。', modality: 'chat', roles: true, default: '' }),
    debug: Schema.boolean().default(false).description('显示插件详细日志，生成日记和互动的模型提示词与响应。')
}).description('空间人设与模型')

const digest = Schema.object({
    enableDailyDigest: Schema.boolean().default(true).description('每天定时撰写日记。'),
    publishDiaryToQzone: Schema.boolean().default(true).description('撰写日记后发布到 QQ 空间。'),
    digestTime: Schema.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/).default('23:50')
        .description('每天开始写日记的时间，按服务器本地时间填写（HH:mm）。'),
    digestMemoryLimit: Schema.number().min(10).max(200).step(1).default(100)
        .description('写日记时最多参考多少条当天新建的活跃记忆，超出时取最近的。'),
    enableDiaryIllustration: Schema.boolean().default(false)
        .description('自动绘制日记插画。每篇日记调用一次 @draw，按绘图模型计费。'),
    diaryIllustrationStyle: Schema.string().role('textarea', { rows: 2 }).default('')
        .description('插画风格，例如柔和的水彩或铅笔线条。留空时由模型根据日记内容选择。')
}).description('每日日记')

// 旧配置用监控数 0 关闭回复。表单和运行时按同一分支取默认值，显式开关优先。
const interaction = (replyDefault: boolean) => Schema.object({
    interactionMonitorPostLimit: (replyDefault ? Schema.number() : Schema.const(0).required()).hidden(),
    enableFriendPostComment: Schema.boolean().default(false).description('允许机器人评论好友新发的动态，包括相册上传动态。'),
    enableFriendPostLike: Schema.boolean().default(false).description('允许机器人给好友新发的动态点赞，可以和评论同时开启。'),
    enableCommentReply: Schema.boolean().default(replyDefault).description('回复自己说说下的新评论，以及好友说说中自己评论下的新回复。相册上传动态仅参与首次互动。'),
    enableInteractionWhitelist: Schema.boolean().default(true).description('只与下列 QQ 号互动。关闭后可与所有可见用户互动。'),
    interactionAllowUserIds: Schema.array(Schema.string()).default([]).description('允许自动点赞、评论或回复的 QQ 号。')
}).description('空间互动')

export const Config: Schema<Config> = Schema.intersect([
    account, models, digest, Schema.union([interaction(false), interaction(true)])
])
