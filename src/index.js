// dsh-qqbot-onebot —— OneBot v11 (SnowLuma / NapCat) 的 dsh IM 通道插件。
//
// 架构（与官方 @tencent-connect/dsh-qqbot 同构，只换传输层）：
//
//   QQ ←SnowLuma→ OneBot WS ←本插件→ ctx.agents → dsh agent loop → LLM
//                                  ↑                              │
//                                  └──── session/event ───────────┘
//
// 功能：
//   收：文字 / @ / 图片（下载到本地）/ 引用 / 群聊历史
//   发：文字分段 / 表情包 / 语音 / 图片 / 截屏
//   工具：memo remind system_info screenshot media open_app power control admin
//         + send_sticker + sing_song
//   特性：确认码 / 主动搭话 / 自主思考 / 群聊历史持久化 / 人设注入
//
// 不做的事：不碰模型路由、不改 agent loop。
// 那些都由 dsh 宿主和其他插件负责——"Plugins, not loop changes"。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

import { OneBotClient } from './transport/onebot-client.js';
import { createOutboundHandler } from './transport/outbound.js';
import { SessionManager } from './session/session-manager.js';
import { ConfigSchema } from './config.js';
import { setupSystemPrompt } from './runtime/system-prompt.js';
import { createReplySender } from './runtime/reply.js';
import { registerExtraTools } from './runtime/extra-tools.js';
import { createScratchPool } from './runtime/scratch.js';
import { createInboundHandler } from './runtime/inbound.js';
import { createBackground } from './runtime/background.js';

import { makeMemoStore, makeReminderStore } from './tools/memo-remind.js';
import { makePcTools, ConfirmStore } from './tools/pc-tools.js';
import { registerAssistantTools } from './tools/register.js';
import { StickerLib } from './tools/stickers.js';
import { SongLib } from './tools/songs.js';
import { TtsEngine } from './tools/tts.js';
import { AndroidBridge } from './tools/android.js';
import { SegmentSender } from './tools/sender.js';
import { PersistentGroupHistory } from './tools/group-history.js';
import { Proactive, proactivePrompt } from './tools/proactive.js';
import { Mind } from './tools/mind.js';
import { Autonomous } from './tools/autonomous.js';
import { Memory } from './tools/memory.js';
import { Learning } from './tools/learning.js';
import { ChatLog } from './tools/chatlog.js';
import { Usage } from './tools/usage.js';
import { pruneOldImages } from './tools/vision.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 读 .env.secret（KEY=VALUE 一行一条，# 开头是注释）。
 *
 * 为什么要插件自己读：cordis.patch.yml 用 `!!js process.env.XXX` 取密钥，
 * 这要求 DSH 进程环境里有对应变量。但 DSH 可能是双击启动、开机自启、
 * 或从别的父进程派生，环境变量经常是空的。读文件最可靠。
 *
 * 读不到就返回空对象——绝不能因为密钥文件缺失让插件整个挂掉。
 */
function readSecretFile(file) {
  const out = {};
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const eq = s.indexOf('=');
    if (eq <= 0) continue;
    const key = s.slice(0, eq).trim();
    const value = s.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key && value) out[key] = value;
  }
  return out;
}

export const name = 'im-onebot';
// tools 必须写进 inject：不声明的话 Cordis 不会等工具服务就绪就调 apply，
// ctx.get('tools') 拿到 undefined，助理工具全注册不上（日志里 count=0），
// 表现就是"机器人能聊天但什么都干不了"。
export const inject = ['agents', 'tools'];
export const Config = ConfigSchema;

export async function apply(ctx, config) {
  const logger = ctx.logger ?? console;
  const agents = ctx.agents;

  // ── 密钥兜底 ────────────────────────────────────────────────
  // cordis.patch.yml 里写的是 `token: !!js process.env.QQONEBOT_TOKEN || ''`，
  // 依赖 DSH 进程环境里有这个变量。但 DSH 怎么启动的不确定（双击、脚本、
  // 开机自启……），环境变量经常是空的，结果 token 为空 → OneBot 服务端立刻踢连接
  // （close code 1005），表现就是"QQ 能连上但一发消息就没反应"。
  // 所以这里直接读插件自己的 .env.secret 兜底，不依赖启动方式。
  const secrets = readSecretFile(path.join(HERE, '..', '.env.secret'));
  const pick = (fromConfig, key) =>
    String(fromConfig || '').trim() || String(secrets[key] || '').trim();

  const selfId = pick(config.selfId, 'QQONEBOT_SELF_ID');
  const token = pick(config.token, 'QQONEBOT_TOKEN');
  const wsUrl = pick(config.wsUrl, 'QQONEBOT_WS_URL') || 'ws://127.0.0.1:3001';
  const ownerQq = pick(config.ownerQq, 'QQONEBOT_OWNER_QQ');

  const dataDir = config.dataDir || path.join(HERE, '..', 'data');

  // ── 错误落盘 ────────────────────────────────────────────────
  // DSH 的 logger 输出到它自己的地方，用户很难找到。插件出问题时要能查，
  // 所以把关键事件额外写一份到 data/plugin.log（只追加，超过 1MB 轮转）。
  const errorLog = path.join(dataDir, 'error.log');
  const traceLog = path.join(dataDir, 'plugin.log');
  const traceLogMaxBytes = 512 * 1024; // plugin.log 到 512KB 就轮转，别无限涨
  let traceEnabled = config.debug === true;

  function appendLog(file, line) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      try {
        if (fs.statSync(file).size > (file === traceLog ? traceLogMaxBytes : 1024 * 1024)) {
          fs.renameSync(file, `${file}.old`);
        }
      } catch {
        // 文件还不存在
      }
      fs.appendFileSync(file, line, 'utf8');
    } catch {
      // 写不了就算了，不能因为记日志把主流程搞挂
    }
  }

  function logError(where, err) {
    const detail = err?.stack || err?.message || String(err);
    appendLog(errorLog, `[${new Date().toISOString()}] ${where}: ${detail}\n`);
    logger.error?.(`[im-onebot] ${where}: ${err?.message || err}`);
  }

  /** 写追踪日志（总会写文件，控制台只在 debug 时打） */
  function trace(msg) {
    const line = `[${new Date().toISOString()}] ${msg}`;
    appendLog(traceLog, line + '\n');
    if (traceEnabled) logger.info?.(`[im-onebot] ${msg}`);
  }

  // ── 热重载残留清理 ──────────────────────────────────────────
  // DSH 会盯插件目录，文件一变就重载插件。实测重载时旧实例的 dispose 并不会
  // 跑，旧的 OneBot 连接一直挂着，结果同一条 QQ 消息被两个实例各处理一次
  // ——用户收到两条一模一样的回复（11:44 那次就是，两条 WS 连接）。
  //
  // 所以把「上一个实例的收尾」挂到跨装载可见的地方。难点是可见性：
  // ESM 模块重载会拿到全新的模块实例，模块里的变量救不了；globalThis 在 vm
  // 沙箱里也可能每次装载各来一份。所以 process（同一 OS 进程里共享的那个）
  // 和 globalThis 都挂上，谁共享就靠谁。
  const LIVE_KEY = '__dsh_im_onebot_live_instances__';
  const live = new Set();
  for (const host of [globalThis, typeof process !== 'undefined' ? process : null]) {
    if (!host) continue;
    const prev = host[LIVE_KEY];
    if (prev instanceof Set) for (const d of prev) live.add(d);
    host[LIVE_KEY] = live;
  }
  trace(`实例注册表就绪，待清旧实例 ${live.size} 个`);
  if (live.size > 0) {
    const stale = [...live];
    live.clear();
    const settled = await Promise.allSettled(stale.map((dispose) => dispose()));
    const failed = settled.filter((r) => r.status === 'rejected').length;
    trace(`热重载：清掉 ${stale.length} 个旧实例${failed ? `（${failed} 个收尾报错）` : ''}`);
  }

  // ── 存储 & 工具 ────────────────────────────────────────────
  const memo = makeMemoStore(dataDir);
  const reminders = makeReminderStore(dataDir);
  const confirm = new ConfirmStore();
  const pcTools = makePcTools({
    pcScript: config.pcScript || path.join(HERE, '..', 'assets', 'pc.ps1'),
    dataDir,
    logger,
  });
  const stickers = new StickerLib(config.stickerDir || path.join(HERE, '..', 'stickers'));
  const songs = new SongLib({
    songDir: config.songDir || path.join(HERE, '..', 'songs'),
    cacheDir: path.join(dataDir, 'song_cache'),
    ffmpeg: config.ffmpeg || 'ffmpeg',
    ffprobe: config.ffprobe || 'ffprobe',
    seconds: config.songSeconds ?? 15,
  });
  const tts = new TtsEngine(
    {
      enabled: config.tts?.enabled ?? true,
      provider: config.tts?.provider ?? 'auto',
      maxChars: config.tts?.maxChars ?? 40,
      ttsDir: path.join(dataDir, 'voice_cache'),
      // 音色用跟旧版同一个 MOSS voice，这样两边听感一致。
      // key/voiceId 走 .env.secret 兜底，跟 QQONEBOT_TOKEN 一个道理：
      // 不指望 dsh 怎么启动、环境变量到底有没有。
      moss: {
        apiKey: pick(config.tts?.moss?.apiKey, 'MOSS_API_KEY'),
        voiceId: pick(config.tts?.moss?.voiceId, 'MOSS_VOICE_ID'),
        baseUrl: pick(config.tts?.moss?.baseUrl, 'MOSS_BASE_URL') || 'https://api.mosi.cn',
        model: pick(config.tts?.moss?.model, 'MOSS_MODEL') || 'moss-tts-1.5-flash',
        language: pick(config.tts?.moss?.language, 'MOSS_LANGUAGE') || 'Chinese',
      },
    },
    logger,
  );
  // ── 安卓手机 ──
  // 让她能「看屏幕 → 想一步 → 动手」。没开就什么都不建，工具也不注册。
  let android = null;
  if (config.android?.enabled) {
    android = new AndroidBridge({
      adb: config.android?.adb || undefined,
      serial: config.android?.serial || undefined,
      python: config.android?.python || undefined,
      timeoutMs: config.android?.timeoutMs ?? 20000,
      maxElements: config.android?.maxUiElements ?? 60,
      screenDir: path.join(dataDir, 'android'),
      logger,
    });
  }

  const history = new PersistentGroupHistory(dataDir, {
    max: config.historyLimit ?? 10,
    ttlHours: 6,
  });
  const mind = new Mind({
    dataDir,
    logger,
    maxThoughts: Number(config.mind?.maxThoughts ?? 12),
    enabled: config.mind?.enabled === true,
    minutes: config.mind?.minutes ?? 40,
    quiet: config.mind?.quiet ?? '2-8',
  });
  // 长期记忆：数据从旧版迁过来，结构和那边一致
  const memory = new Memory({ dataDir, logger });
  // 自主学习：她攒下来的流行语/梗/口癖，素材是最近的聊天流水
  const learning = new Learning({ dataDir, logger });
  const chatlog = new ChatLog({ dataDir, logger });
  // 自主活动：没人找她时，她自己决定去干点什么（翻手机、查东西、发呆）
  const autonomous = new Autonomous({ dataDir, logger });
  // token 用量：每次模型调用都记一笔，她要能回答「今天花了多少」
  const usage = new Usage({ dataDir, logger });

  // ── 失败重试 ───────────────────────────────────────────────
  // DSH 有个间歇性 bug：agent 某一轮会抛 `() => current could not be cloned`，
  // 与插件无关（GUI 会话也一样中招，只是 DSH 会自己重试）。QQ 的 turn 一旦
  // error 就结束，不会自动重试。所以这里记下「每个会话最后一条消息」，
  // turn 报错时自动重发一次。
  const lastMessage = new Map(); // sessionKey -> { message, replyTarget, retried }
  let retryCount = 0;
  const MAX_RETRY = 2; // 最多重试 2 次，避免死循环
  // 主人白名单：ownerQq 为空时，助理工具对所有人关闭（安全默认），
  // 绝不能让"没配主人"变成"所有人都是主人"。
  const owners = new Set(
    String(ownerQq || '')
      .replace(/，/g, ',')
      .replace(/\s+/g, ',')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const ownerEnabled = owners.size > 0;
  if (!ownerEnabled) {
    logger.warn?.('[im-onebot] 未配置 ownerQq，助理工具（memo/remind/电脑操作）全部关闭');
  } else {
    logger.info?.(`[im-onebot] 主人：${[...owners].join(',')}`);
  }

  function isOwner(userId) {
    return ownerEnabled && owners.has(String(userId));
  }

  // ── 会话 & 传输 ────────────────────────────────────────────
  // pluginRoot 传给 SessionManager 当 agent 的默认 cwd：
  // 插件就在 DSH 工作区里，用它当 cwd 才不会踩沙箱
  const manager = new SessionManager(
    ctx,
    agents,
    { ...config, selfId, pluginRoot: path.join(HERE, '..') },
    logger,
  );
  const client = new OneBotClient({
    wsUrl,
    token,
    logger,
    trace,
  });
  const sender = new SegmentSender({ client, logger });

  const sendText = (target, text) => sender.text(target, text);
  const sendImage = (target, file) => sender.image(target, file);
  const sendVoice = (target, file) => sender.voice(target, file);

  // 发一条回复（TTS / 气泡 / 表情包），实现见 runtime/reply.js
  const deliverReply = createReplySender({
    config, tts, stickers, chatlog, logger, sendText, sendImage, sendVoice,
  });

  // ── 出站 ───────────────────────────────────────────────────
  const outbound = createOutboundHandler({
    send: async (target, text, record) => {
      await deliverReply(target, text, record);
      // 成功发出回复，这轮就结束了，清掉待重试标记
      lastMessage.delete(record.sessionKey);
    },
    manager,
    config,
    logger,
    trace,
    // 本轮失败时的自动重发：把这条消息再塞回 agent 的 inbox
    onTurnError: async (record, detail) => {
      const cached = lastMessage.get(record.sessionKey);
      if (!cached || cached.retried >= MAX_RETRY) return;
      cached.retried += 1;
      trace(
        `[retry] 本轮失败（${detail}），重发第 ${cached.retried} 次 session=${record.sessionKey}`,
      );
      // 重新投递同一条消息
      record.agent.followup(cached.message);
      await record.agent.whenIdle?.().catch(() => {});
    },
    usage,
  });
  ctx.on('session/event', outbound);

  // 诊断：把 session/event 的原始参数形态记下来，确认事件签名是不是 (session, event)。
  // 只在 debug 打开时记——它会为每一个 DSH 会话事件写一行，
  // 常开的话 GUI 一活跃就能把 plugin.log 刷爆，真正的 QQ 日志全被埋掉。
  if (traceEnabled) {
    ctx.on('session/event', (...args) => {
      try {
        const desc = args.map((a) => {
          if (a == null) return String(a);
          if (typeof a !== 'object') return typeof a;
          const keys = Object.keys(a);
          return `{${keys.slice(0, 8).join(',')}}`;
        });
        trace(`RAW session/event args=${args.length} ${desc.join(' | ')}`);
      } catch {
        // 诊断代码不能影响主流程
      }
    });
  }


  // ── 人设注入 ───────────────────────────────────────────────
  // 只对 QQ 会话生效：把 DSH 编码助手的默认提示词整体换掉，只留人设 +
  // 时间 / 身份 / 记忆 / 念头 / 学到的说法。细节见 runtime/system-prompt.js。
  if (config.personaFile !== false) {
    setupSystemPrompt({
      ctx,
      manager,
      isOwner,
      memory,
      mind,
      learning,
      autonomous,
      usage,
      config,
      logger,
      trace,
      logError,
      personaFile: config.personaFile || path.join(HERE, '..', 'prompts', 'persona.txt'),
    });
  }

  // ── 助理工具 ───────────────────────────────────────────────
  // 这一步失败不能让整个插件挂掉（表情包/识图/聊天还要用），
  // 但也绝对不能静默——把错误写进日志，否则就是"工具莫名不可用"。
  let toolReg = { count: 0 };
  try {
    trace('准备注册助理工具');
    toolReg = registerAssistantTools({
      ctx,
      tools: pcTools,
      memo,
      reminders,
      confirm,
      manager,
      config,
      logger,
      isOwner,
      sessionKeyOf: (agent) => manager.findByAgent(agent)?.sessionKey ?? null,
      senderIdOf: (agent) => manager.findByAgent(agent)?.senderId ?? null,
      learning,
      android,
      sendImage,
      usage,
      memory,
    });
    trace(`助理工具注册结束 count=${toolReg?.count}`);
  } catch (err) {
    logError('助理工具注册异常', err);
    trace(`助理工具注册异常: ${err?.message || err}`);
  }

  // ── 表情包 / 唱歌 / 识图 工具 ──────────────────────────────
  await registerExtraTools({
    toolsService: ctx.get('tools'),
    ctx,
    config,
    manager,
    stickers,
    songs,
    logger,
    trace,
    sendImage,
    sendVoice,
  });

  // ── 入站 ───────────────────────────────────────────────────
  // 处理 QQ 消息的细节都在 runtime/inbound.js，这里只负责接上和挂错误日志。
  const inbound = createInboundHandler({
    ctx,
    config,
    selfId,
    dataDir,
    logger,
    trace,
    logError,
    manager,
    history,
    chatlog,
    memory,
    confirm,
    pcTools,
    android,
    isOwner,
    sendText,
    lastMessage,
  });
  client.on('message', (event) => {
    void inbound.handleInbound(event).catch((err) => {
      logError('处理消息异常', err);
    });
  });



  // ── 主动搭话 ───────────────────────────────────────────────
  // 主人和非主人两套频率：主人那边安静点，非主人那边更主动（新认识的人
  // 不维系很快就断了）。具体数值见 proactive.js 的 TIERS。
  //
  // coldStart：没聊过的人也主动找。内存里的会话表只有聊过的人、重启还会清空，
  // 所以这条路要靠 QQ 好友列表补人——由 friends() 现拿，onColdSpeak 负责发。
  // 每个目标最近主动说过的正文：下次生成时避开重复（最多留 4 条）。
  const recentProactive = new Map();
  const proactive = new Proactive({
    config: {
      enabled: config.proactive?.enabled ?? false,
      minutes: config.proactive?.minutes ?? 30,
      maxIdleHours: config.proactive?.maxIdleHours ?? 12,
      quiet: config.proactive?.quiet ?? '0-8',
      groups: config.proactive?.groups ?? false,
      coldStart: config.proactive?.coldStart !== false,
      // 主人档
      ownerChance: config.proactive?.ownerChance,
      ownerMaxPerDay: config.proactive?.ownerMaxPerDay,
      ownerCooldownHours: config.proactive?.ownerCooldownHours,
      // 非主人档（默认比主人积极得多）
      otherChance: config.proactive?.otherChance,
      otherMaxPerDay: config.proactive?.otherMaxPerDay,
      otherCooldownHours: config.proactive?.otherCooldownHours,
    },
    logger,
    dataDir,
    sessions: () => manager.activeSessions(),
    isOwner,
    selfId,
    // 连接断了就别让 proactive 空转。
    //
    // 之前这里每次都去调 getFriendList()，连接断开时抛「OneBot 未连接」，
    // 于是 plugin.log 每半小时刷一行失败，而且因为拿不到好友列表，
    // 「找没聊过的人」这条路整个失效——表现出来就是"不会主动对话了"。
    // 现在先看连接状态：断着就直接返回空，让 tick 自然跳过这一轮，
    // 一个字都不记（重连之后自然恢复）。
    friends: async () => {
      if (!client.connected) return [];
      try {
        const list = await client.getFriendList();
        return Array.isArray(list) ? list : [];
      } catch (err) {
        trace(`[proactive] 拿好友列表失败: ${err?.message || err}`);
        return [];
      }
    },
    onColdSpeak: async (qq, seed) => {
      // 没聊过的人（或重启后还没恢复活跃会话的老朋友）：走这个 QQ 的真实会话。
      //
      // 以前这里用 scratch 的 'cold' agent 生成，但那个 agent 不在 manager 里，
      // system-prompt 钩子认不出它是 QQ 会话，用的是 DSH 编码助手的默认提示词
      // ——人设、记忆、学到的说法都没有，所以开场白永远像模板。而且它发的话
      // 不进入任何聊天历史，对方回了「啥啊」它自己都不知道刚才说了什么。
      // 现在 getOrCreate 拿真实会话：旧会话会被 resume，新人则建一个真会话；
      // 人设/记忆/上下文与正常聊天一致，开场白也会留在历史里。
      if (!client.connected) {
        trace(`[proactive] 连接断着，这次不找 ${qq}`);
        return;
      }
      const target = { scope: 'c2c', targetId: String(qq), msgId: null };
      try {
        const record = await manager.getOrCreate('c2c', String(qq), String(qq), target);
        if (typeof manager.onSpeak === 'function') {
          await manager.onSpeak(record, seed);
        }
        trace(`[proactive] 主动找 ${qq}（会话 ${record.sessionKey}）`);
      } catch (err) {
        trace(`[proactive] 给 ${qq} 发主动消息失败: ${err?.message || err}`);
        logger.warn?.(`[proactive] 给 ${qq} 发主动消息失败: ${err?.message || err}`);
      }
    },
  });

  manager.onSpeak = async (record, seed) => {
    // 连接断了就别让她开口：followup 跑完 outbound 也发不出去，
    // 白烧一次完整上下文。等重连之后下一轮自然会说。
    if (!client.connected) {
      trace('[proactive] 连接断着，这轮不开口');
      return;
    }
    const thought = mind.pickFor(record.sessionKey);
    const prompt = proactivePrompt(seed, {
      lastMessage: record.lastMessage,
      thought: thought?.text,
      recentOpeners: recentProactive.get(String(record.peerId)) || [],
    });
    const llm = await import('@deepseek-ai/dsh-llm');
    const startedAt = Date.now();
    record.agent.followup(
      llm.createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      }),
    );
    if (thought) mind.markActed(thought);
    try {
      await record.agent.whenIdle?.();
    } catch {
      // ignore
    }
    // 记下这次真的发出去的正文，下次生成时让它避开重复的句子/句式。
    // deliverReply 是异步发送，稍等片刻再从 chatlog 里取这一轮她发的最后一条。
    setTimeout(() => {
      try {
        const row = chatlog
          .recent(30)
          .reverse()
          .find((r) => r.self && String(r.peer) === String(record.peerId) && r.ts >= startedAt);
        if (!row?.text) return;
        const prev = recentProactive.get(String(record.peerId)) || [];
        recentProactive.set(String(record.peerId), [...prev, row.text].slice(-4));
      } catch {
        // 记不到就算了，不影响下一轮
      }
    }, 800).unref?.();
  };

  proactive.start();

  // 后台临时 agent 池（自主思考、自主活动、自主学习共用），见 runtime/scratch.js
  const scratchPool = createScratchPool({
    ctx,
    agents,
    manager,
    config,
    selfId,
    logger,
    pluginRoot: path.join(HERE, '..'),
  });
  const { runScratchAgent } = scratchPool;

  // ── 后台循环：自主思考 / 自主活动 / 自主学习 ─────────────────
  // 三个定时器（念头、行动、学习）都在 runtime/background.js 里，
  // 这里只负责把它们接起来。start() 会按各自开关启动。
  const background = createBackground({
    config,
    logger,
    trace,
    dataDir,
    manager,
    mind,
    autonomous,
    learning,
    chatlog,
    android,
    isOwner,
    selfId,
    sendText,
    runScratchAgent,
  });
  background.start();


  // ── 定时清理 ───────────────────────────────────────────────
  const mediaDir = path.join(dataDir, 'media');
  const maxImageFiles = Number(config.vision?.maxFiles ?? 20);

  // 启动时先清一次：上次运行可能留下超过上限的图片
  try {
    const n = pruneOldImages(mediaDir, maxImageFiles);
    if (n > 0) trace(`启动清理：删掉 ${n} 张旧图片`);
  } catch {
    // 清理失败不影响启动
  }

  const cleanupTimer = setInterval(() => {
    history.prune();
    void tts.cleanup(24).then?.(() => {}).catch?.(() => {});
    songs.cleanup(6);
    // 手机截图攒得快（每次看屏幕两张），按张数留最新的
    if (android) android.cleanup(config.android?.maxScreens ?? 60);
    try {
      const n = pruneOldImages(mediaDir, maxImageFiles);
      if (n > 0) trace(`定时清理：删掉 ${n} 张旧图片`);
    } catch {
      // 单次失败下次再试
    }
  }, 3600 * 1000);
  cleanupTimer.unref?.();

  // ── 生命周期 ───────────────────────────────────────────────
  client.on('connected', () => {
    if (selfId) return;
    void (async () => {
      try {
        const info = await client.getLoginInfo();
        if (info?.user_id) logger.info?.(`[im-onebot] 登录账号 ${info.user_id} (${info.nickname ?? ''})`);
      } catch {
        // ignore
      }
    })();
  });

  ctx.effect(() => {
    logger.info?.(
      `[im-onebot] 启动：${wsUrl} selfId=${selfId || '(待探测)'} token=${token ? '已配置' : '空！'}`,
    );
    // 工具计数：助理工具 + 识图 + 表情包 + 唱歌，全算上
    const totalTools =
      toolReg.count +
      (config.vision?.enabled !== false ? 1 : 0) +
      (stickers.count > 0 ? 1 : 0) +
      (songs.count > 0 ? 1 : 0);
    logger.info?.(
      `[im-onebot] 能力：工具 ${totalTools} | 表情包 ${stickers.count} | 曲库 ${songs.count} | TTS ${tts.enabled ? '开' : '关'}`,
    );
    trace(
      `启动完成 工具=${totalTools} 表情包=${stickers.count} 曲库=${songs.count} cwd=${config.cwd || path.join(HERE, '..')}`,
    );
    // 连不上 OneBot 服务端时最难查的就是"到底有没有发起连接"。
    // 这行落盘一次，能区分"没调用 start"和"调了但连不上"。
    trace(`准备连接 OneBot ${wsUrl} token=${token ? '已配置' : '空！'}`);
    client.start();
    const dispose = async () => {
      // 自己从全局表里摘掉：正常 dispose 之后不能再被热重载再调一次
      live.delete(dispose);
      logger.info?.('[im-onebot] 停止');
      proactive.stop();
      background.stop();
      clearInterval(cleanupTimer);
      history.flush();
      // 聊天流水是延迟落盘的，退出前必须冲一次，不然最后一段学习素材就丢了
      chatlog.flush();
      // 用量是延迟落盘的，退出前冲一次，不然最后几轮的账就丢了
      usage.flush();
      await manager.disposeAll();
      await scratchPool.disposeAll();
      await client.stop();
    };
    // 挂进全局表，热重载时新实例能替我收尾
    live.add(dispose);
    return dispose;
  }, 'im-onebot.lifecycle');
}
