// 配置 schema。
//
// schemastery 的导出形态是「默认导出即 Schema 本体」：
//   import Schema from '@deepseek-ai/schemastery'
// 它没有名为 Schema 的具名导出，写错会在 ESM 链接期直接报错，
// 插件根本加载不起来。

import Schema from '@deepseek-ai/schemastery';

export const ConfigSchema = Schema.object({
  // ── 连接 ──
  wsUrl: Schema.string()
    .default('ws://127.0.0.1:3001')
    .description('OneBot v11 WebSocket 地址（SnowLuma / NapCat 的 WS 服务端）'),
  token: Schema.string().default('').description('OneBot access token'),
  selfId: Schema.string().default('').description('机器人 QQ 号（必填，否则 @ 判定不准）'),

  // ── 模型 ──
  provider: Schema.string().default('').description('LLM provider（留空走宿主默认）'),
  model: Schema.string().default('').description('模型名（留空走宿主默认）'),
  preset: Schema.string().default('').description('agent preset id'),
  cwd: Schema.string().default('').description('agent 工作目录'),

  // ── 人设 ──
  personaFile: Schema.string().default('').description('人设文件路径（默认 prompts/persona.txt）'),
  groupPrompt: Schema.string().default('').description('群聊额外 system prompt'),
  directPrompt: Schema.string().default('').description('私聊额外 system prompt'),

  // ── 数据目录 ──
  dataDir: Schema.string().default('').description('数据目录（默认插件下 data/）'),
  pcScript: Schema.string().default('').description('pc.ps1 路径'),
  stickerDir: Schema.string().default('').description('表情包目录'),
  songDir: Schema.string().default('').description('曲库目录'),
  ffmpeg: Schema.string().default('ffmpeg').description('ffmpeg 路径'),
  ffprobe: Schema.string().default('ffprobe').description('ffprobe 路径'),
  songSeconds: Schema.number().default(15).description('唱歌截取秒数'),

  // ── 行为 ──
  ownerQq: Schema.string().default('').description('主人 QQ 号，逗号分隔；只有主人能用助理工具（memo/remind/电脑操作等）'),
  requireMention: Schema.boolean().default(true).description('群聊是否需要 @ 才触发'),
  textChunkLimit: Schema.number().default(4500).description('单条消息最大字符数（防超长的硬切）'),
  bubbleMaxChars: Schema.number().default(90).description('每条 QQ 气泡大概多长（字）'),
  maxBubbles: Schema.number().default(3).description('一次最多连发几条气泡'),
  sessionIdleTimeout: Schema.number().default(1800000).description('会话闲置超时 ms'),
  historyLimit: Schema.number().default(10).description('群聊历史缓冲条数'),
  confirmDangerous: Schema.boolean().default(true).description('危险操作是否要确认码'),
  debug: Schema.boolean().default(false).description('调试日志'),

  // ── 表情包 ──
  stickerAutoChance: Schema.number().default(0.15).description('回复后自动附表情包的概率，0 关闭'),

  // ── 语音 ──
  tts: Schema.object({
    enabled: Schema.boolean().default(true).description('是否启用语音'),
    chance: Schema.number().default(0.12).description('多少比例的回复改发语音，0 关闭'),
    provider: Schema.string().default('auto').description('auto / moss / sapi；edge 会降级到 sapi（Node 侧无 edge-tts）'),
    maxChars: Schema.number().default(40).description('超过这么多字就不念了'),
    moss: Schema.object({
      apiKey: Schema.string().default('').description('MOSS API Key'),
      voiceId: Schema.string().default('').description('MOSS 音色 ID'),
      baseUrl: Schema.string().default('https://api.mosi.cn').description('MOSS base URL'),
      model: Schema.string().default('moss-tts-1.5-flash').description('MOSS 模型'),
      language: Schema.string().default('Chinese').description('语言'),
    }).default({}),
  }).default({}),

  // ── 图片理解 ──
  vision: Schema.object({
    enabled: Schema.boolean().default(true).description('是否注册识图工具'),
    download: Schema.boolean().default(true).description('是否下载对方发的图片'),
    maxImages: Schema.number().default(3).description('一次最多看几张'),
    maxMB: Schema.number().default(10).description('单张图片大小上限 MB'),
    maxFiles: Schema.number().default(20).description('本地图片最多留几张，超过删最老的'),
    maxTokens: Schema.number().default(320).description('视觉分析输出上限'),
    // 显式视觉模型端点：留空则尝试从宿主 llm 服务探测。
    // 宿主的 provider 接入信息（baseURL/apiKey）有时拿不到明文，此时填这三项兜底。
    baseUrl: Schema.string().default('').description('视觉模型 API base，如 https://api.deepseek.com'),
    apiKey: Schema.string().default('').description('视觉模型 API Key'),
    model: Schema.string().default('').description('视觉模型名，如 deepseek-flash'),
  }).default({}),

  // ── 自主思考 ──
  mind: Schema.object({
    enabled: Schema.boolean().default(false).description('是否定时生成内心念头（默认关，同 proactive 保守）'),
    minutes: Schema.number().default(40).description('隔几分钟想一次'),
    maxThoughts: Schema.number().default(12).description('最多保留几条念头'),
    quiet: Schema.string().default('2-8').description('不打扰的时段，如 2-8'),
  }).default({}),

  // ── 安卓手机 ──
  // 让她能「看屏幕 → 想一步 → 动手」，真机或模拟器都行（走 adb）。
  // enabled: false 时这套工具完全不注册，别的功能不受影响。
  android: Schema.object({
    enabled: Schema.boolean().default(false).description('是否接安卓设备'),
    adb: Schema.string().default('').description('adb.exe 路径，留空自动找'),
    serial: Schema.string().default('').description('设备序列号；只有一台设备时留空'),
    python: Schema.string().default('').description('跑编号叠图脚本的 python，留空自动找'),
    timeoutMs: Schema.number().default(20000).description('单条 adb 命令超时 ms'),
    maxUiElements: Schema.number().default(60).description('一次最多列多少个元素'),
    maxScreens: Schema.number().default(60).description('本地最多留几张截图'),
    appAllow: Schema.array(Schema.string()).default([]).description('允许她打开的包名；空 = 全部允许'),
  }).default({}),

  // ── 自主学习 ──
  // 她自己扫最近的聊天记录，把流行语、梗、别人的口癖攒下来，下次说话带得上。
  learn: Schema.object({
    enabled: Schema.boolean().default(true).description('是否自主学习流行语/梗/口癖'),
    minutes: Schema.number().default(30).description('隔几分钟扫一次聊天记录'),
    firstDelayMinutes: Schema.number().default(3).description('启动后隔几分钟先扫一次（补上离线期间的）'),
    quiet: Schema.string().default('3-8').description('这段时间不扫描，如 3-8'),
    sample: Schema.number().default(60).description('每次扫描最多看多少条聊天流水'),
  }).default({}),

  // ── 自主活动 ──
  // 跟 mind（自主思考）的区别：mind 只是想想，这里是真去做。
  // 她想去看手机就真的调 android_ui，想查东西就真的上网查。
  autonomous: Schema.object({
    enabled: Schema.boolean().default(true).description('是否让她自己找事做'),
    minutes: Schema.number().default(20).description('隔几分钟问一次「要不要动」'),
    chance: Schema.number().default(0.15).description('每次真动的概率'),
    maxPerDay: Schema.number().default(4).description('一天最多自己动几次'),
    cooldownHours: Schema.number().default(2).description('两次之间至少隔多久'),
    quiet: Schema.string().default('2-8').description('这段时间不动，如 2-8'),
    tellOwner: Schema.boolean().default(true).description('干完要不要主动跟主人说'),
  }).default({}),

  // ── 主动搭话 ──
  // 主人和非主人用两套参数：主人那边可以安静点，非主人那边更主动。
  // 留空就用 proactive.js 里 TIERS 的默认值（非主人明显更积极）。
  proactive: Schema.object({
    enabled: Schema.boolean().default(false).description('是否主动搭话'),
    minutes: Schema.number().default(30).description('检查间隔（分钟）'),
    maxIdleHours: Schema.number().default(12).description('超过这么久没聊就不打扰（coldStart 开启时不生效）'),
    quiet: Schema.string().default('0-8').description('不打扰的时段，如 0-8'),
    groups: Schema.boolean().default(false).description('是否也主动在群里说话'),
    coldStart: Schema.boolean().default(true).description('是否也主动找从没聊过的好友'),

    ownerChance: Schema.number().default(0.15).description('对主人：每次触发的概率'),
    ownerMaxPerDay: Schema.number().default(3).description('对主人：每天最多几次'),
    ownerCooldownHours: Schema.number().default(4).description('对主人：两次之间的冷却（小时）'),

    otherChance: Schema.number().default(0.45).description('对非主人：每次触发的概率（比主人积极）'),
    otherMaxPerDay: Schema.number().default(8).description('对非主人：每天最多几次'),
    otherCooldownHours: Schema.number().default(1.5).description('对非主人：两次之间的冷却（小时）'),
  }).default({}),

  // ── 访问控制 ──
  access: Schema.object({
    c2cMode: Schema.string().default('open').description('私聊访问模式 open/allowlist/disabled'),
    c2cAllow: Schema.array(Schema.string()).default([]).description('私聊白名单'),
    groupMode: Schema.string().default('open').description('群聊访问模式'),
    groupAllow: Schema.array(Schema.string()).default([]).description('群聊白名单'),
  }).default({}),
});

export default ConfigSchema;
