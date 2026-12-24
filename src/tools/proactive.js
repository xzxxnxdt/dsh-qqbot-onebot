// 主动搭话：隔一段时间没消息，主动找人说一句话。
//
// 逻辑照搬原 bot：
//   - 每 proactiveMinutes 检查一次
//   - 只在「最近有过对话」的会话里挑（从没聊过的号不骚扰）
//   - 有概率触发，有每日上限、冷却时间、安静时段
//   - 说什么由 DSH 的模型生成（走 agent，不是另起一套）
//
// 主人和非主人用两套参数：
//   主人那边她可以安静点（本来就天天聊，不用天天找）；
//   非主人那边要更主动（新认识的人，冷了就断了）。
//   两套参数各自有独立的每日上限，互不占额度。
//
// 与 DSH 的结合方式：
//   主动搭话本质就是「往 agent 里塞一条假用户消息」，让 agent 正常回复，
//   回复再由 outbound 发出去。这样人设、工具、记忆全都自动复用。

import { loadJson, saveJson } from './storage.js';
import { inQuietHours } from '../util/quiet.js';
import path from 'node:path';

// 主动开口的「灵感角度」——不是话题，更不是台词。
//
// 之前这里是一串具体话题（今天吃的什么/周末打算怎么过/最近睡得怎么样）。
// 模型几乎照着题目问，结果每次主动开口都像同一张问卷：
// 「吃了吗」「在忙啥」「最近怎么样」「突然想起你了」。
//
// 现在只给抽象方向，再临时抽一个表达方式和语气组合；三者都只是方向，
// 提示词会明确禁止照抄，并禁用常见的开场白套话。
export const SEEDS = [
  '此刻的作息或状态（比如太晚、饭点、刚醒、有点困）',
  '刚刚发生的一件很小的事，随口带一句',
  '一个具体又有点怪的小问题，别问吃了吗、在干嘛、最近怎么样',
  '对某件小事的一句吐槽（天气、通勤、吃的、困、无聊、钱包）',
  '想拉对方一起做件很小的事（打游戏、听歌、看个东西），不勉强',
  '一句嘴硬的关心，别客套，别说注意身体、早点休息',
  '半句话或一个语气词，留个话头，不追问',
  '一个突然冒出来的怪念头或假设，随口说说',
  '对方之前提过的一个小细节，隔了一阵突然有了反应',
  '直接说现在的心情或状态，不解释原因',
  '想起两人之间某个共同的小事或梗，轻轻带一句',
  '单纯想跟对方说句话，但别用想找人说说话这种说法',
  '稍微损对方一句但并不真生气，带点熟人的随意',
  '承认自己这会儿有点无聊，但别像在诉苦',
];

/** 从没聊过的人没有共同上下文：不能给「接着上次聊」「想起对方的小习惯」这类角度 */
export const COLD_SEEDS = [
  '此刻的时间或作息（比如几点、犯困、饿了）',
  '一个具体又有点怪的小问题，别问吃了吗、在干嘛、最近怎么样',
  '对某件小事的一句吐槽（天气、通勤、吃的、困、无聊、手机）',
  '一个突然冒出来的怪念头或假设，随口说说',
  '直接说现在的一点点状态或心情，不解释原因',
  '半句话或一个语气词，留个话头，不追问',
  '随口猜一句对方现在可能在干嘛，但别查户口',
  '一句嘴硬的关心，别客套',
];

const FORMS = [
  '只说一句陈述，不提问',
  '丢一个具体、有点意外的小问题，别像查户口',
  '只说半句，或者一个短感叹，留个话头',
  '轻轻吐槽一句，别长篇',
  '逗对方一下，点到为止',
  '说一句自己的小糗事，别卖惨',
  '直接开口，不铺垫',
];

const TONES = [
  '懒懒的，像刚醒或者快睡了',
  '随口，想到哪说到哪',
  '嘴硬、不太坦率',
  '有点无聊，软绵绵的',
  '心情还不错，轻快一点',
  '带点困意，句子短一点',
  '稍微欠欠的，像熟人互损',
  '有点饿或馋，但别提吃了吗',
];

/**
 * 抽一条「灵感方向 + 表达方式 + 语气」。
 * 导出出来是为了能单独测；日常调用不传参数即可。
 */
export function composeOpenerBrief(pool = SEEDS, rng = Math.random) {
  const pick = (arr) => arr[Math.floor(rng() * arr.length) % arr.length];
  return `${pick(pool)}；表达方式：${pick(FORMS)}；语气：${pick(TONES)}`;
}

/**
 * 两套频率参数。
 *
 * 为什么要分开：主人是「天天都在聊」，主动找他的边际价值低；
 * 非主人多半是刚加的朋友/群友，不主动维系很快就忘了你。
 * 所以非主人给更高的概率、更高的每日上限、更短的冷却。
 */
export const TIERS = {
  owner: { chance: 0.15, maxPerDay: 3, cooldownHours: 4 },
  // 非主人：50% 概率，无冷却，无每日上限（主人明确要求"不需要上限"）。
  // maxPerDay 用 Infinity 表示不设限——注意 countFor >= Infinity 永远为假，
  // 所以额度检查天然通过，不需要在别处特判。
  other: { chance: 0.5, maxPerDay: Infinity, cooldownHours: 0 },
};

export class Proactive {
  #config;
  #logger;
  #stateFile;
  #state;
  #timer = null;
  #sessions; // 提供活跃会话列表的函数
  #isOwner; // 判断某个 peer 是不是主人
  #friends; // 拿好友列表的函数（coldStart 用）
  #onColdSpeak; // 给「没聊过的人」发消息的函数
  #selfId; // 机器人自己的 QQ 号，永远不是搭话目标

  constructor({ config, logger, dataDir, sessions, isOwner, friends, onColdSpeak, selfId }) {
    this.#config = config;
    this.#logger = logger;
    this.#stateFile = path.join(dataDir, 'proactive_state.json');
    this.#sessions = sessions;
    this.#isOwner = isOwner;
    this.#friends = friends;
    this.#onColdSpeak = onColdSpeak;
    this.#selfId = String(selfId || '');
    this.#state = loadJson(this.#stateFile, {
      date: '',
      count: 0,
      ownerCount: 0,
      otherCount: 0,
      last: {},
      seedHistory: {},
    });
    // 老状态文件只有 count，补上两个分项，免得升级后读不到
    if (this.#state.ownerCount === undefined) this.#state.ownerCount = 0;
    if (this.#state.otherCount === undefined) this.#state.otherCount = 0;
    // 每个目标最近用过的角度（避免同一个人反复收到同一种开场）
    if (!this.#state.seedHistory || typeof this.#state.seedHistory !== 'object') this.#state.seedHistory = {};
  }

  get enabled() {
    return this.#config.enabled !== false;
  }

  start() {
    if (!this.enabled) return;
    const minutes = Number(this.#config.minutes ?? 30);
    if (!Number.isFinite(minutes) || minutes <= 0) return;

    this.#timer = setInterval(() => {
      void this.tick().catch((err) => {
        this.#logger?.warn?.(`[proactive] 出错了: ${err?.message || err}`);
      });
    }, minutes * 60 * 1000);
    this.#timer.unref?.();
    this.#logger?.info?.(`[proactive] 已启用，每 ${minutes} 分钟检查一次`);
  }

  stop() {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** 这个会话归哪一档 */
  #tierOf(session) {
    const peer = String(session?.peerId ?? '');
    const owner = typeof this.#isOwner === 'function' ? this.#isOwner(peer) : false;
    return owner ? 'owner' : 'other';
  }

  /** 这一档的实际参数（配置里的值可以覆盖默认） */
  #paramsFor(tier) {
    const base = TIERS[tier] ?? TIERS.other;
    const cfg = this.#config ?? {};
    const prefix = tier === 'owner' ? 'owner' : 'other';
    const pick = (name, fallback) => {
      const v = cfg[`${prefix}${name[0].toUpperCase()}${name.slice(1)}`];
      return v === undefined || v === null || v === '' ? fallback : Number(v);
    };
    return {
      chance: pick('chance', base.chance),
      maxPerDay: pick('maxPerDay', base.maxPerDay),
      cooldownHours: pick('cooldownHours', base.cooldownHours),
    };
  }

  /** 一次检查：决定要不要主动说话，以及对谁说 */
  async tick() {
    if (!this.enabled) return;
    if (this.#inQuietHours()) return;
    this.#rollDate();

    const now = Date.now();
    const idleMax = Number(this.#config.maxIdleHours ?? 12) * 3600 * 1000;
    // 没聊过的人也要能主动找。这个开关关掉就退回「只找聊过的人」。
    const coldStart = this.#config.coldStart !== false;

    // 1) 聊过的人：最近说过话、但现在安静了一阵子的
    const warm = this.#sessions()
      .filter((s) => {
        const idle = now - s.lastActivity;
        if (idle < 20 * 60 * 1000) return false; // 刚聊完，别急着开口
        // coldStart 开着就不卡上限——半年前聊过一句的人也能重新搭话
        if (!coldStart && idle > idleMax) return false;
        return true;
      })
      .filter((s) => this.#config.groups === true || s.scope !== 'group')
      // 排除机器人自己：会话表里可能有自己的私聊，
      // 拿它当目标就是自己给自己发消息。
      .filter((s) => !this.#selfId || String(s.peerId) !== this.#selfId);

    // 2) 没聊过的人：从好友列表里补。这部分靠外部注入的 friends() 拿
    let cold = [];
    if (coldStart && typeof this.#friends === 'function') {
      try {
        const list = await this.#friends();
        const known = new Set(warm.map((s) => String(s.peerId)));
        cold = (Array.isArray(list) ? list : [])
          .map((f) => String(f?.user_id ?? f?.uin ?? ''))
          .filter((qq) => qq && !known.has(qq))
          .filter((qq) => !this.#selfId || qq !== this.#selfId)
          // 主人就算暂时没有活跃会话，也不是「没聊过的人」。绝不拿陌生人开场白去找主人。
          .filter((qq) => !(typeof this.#isOwner === 'function' && this.#isOwner(qq)))
          .map((qq) => ({
            key: `cold:${qq}`,
            peerId: qq,
            scope: 'c2c',
            // 没聊过 = 当成「很久没说话」处理，让 idle 判定直接通过
            lastActivity: 0,
            lastMessage: '',
            cold: true,
            speak: async (seed) => {
              if (typeof this.#onColdSpeak === 'function') {
                await this.#onColdSpeak(qq, seed);
              }
            },
          }));
      } catch (err) {
        this.#logger?.warn?.(`[proactive] 拿好友列表失败: ${err?.message || err}`);
      }
    }

    const pool = [...warm, ...cold];

    // 按档位筛：各自看自己的冷却和额度
    const candidates = pool.filter((s) => {
      const tier = this.#tierOf(s);
      const { maxPerDay, cooldownHours } = this.#paramsFor(tier);
      if (this.#countFor(tier) >= maxPerDay) return false;
      const lastAt = this.#state.last?.[s.key] ?? 0;
      // 用 >=：cooldownHours=0 时 now-lastAt 可能是 0（同一毫秒），
      // 用 > 会把它挡住，表现出来就是「设了无冷却却隔一次才发一条」。
      return now - lastAt >= cooldownHours * 3600 * 1000;
    });

    if (candidates.length === 0) return;

    const target = candidates[Math.floor(Math.random() * candidates.length)];
    const tier = this.#tierOf(target);
    const { chance } = this.#paramsFor(tier);
    if (Math.random() > chance) return;

    const seed = this.#pickBrief(target.key, target.cold === true);

    this.#logger?.info?.(`[proactive] 想对 ${target.key}（${tier}）说：${seed}`);
    this.#markSent(target.key);
    this.#bump(tier);
    this.#save();

    try {
      await target.speak(seed);
    } catch (err) {
      this.#logger?.warn?.(`[proactive] 发送失败: ${err?.message || err}`);
    }
  }

  #inQuietHours() {
    return inQuietHours(this.#config.quiet ?? '0-8');
  }

  /**
   * 给这个目标抽一个最近的「灵感角度」。
   * 同一个目标最近用过的角度的不用，避免几轮下来都是同一种开场。
   */
  #pickBrief(key, cold = false) {
    const pool = cold ? COLD_SEEDS : SEEDS;
    const hist = this.#state.seedHistory ?? {};
    const recent = new Set(Array.isArray(hist[key]) ? hist[key] : []);
    const fresh = pool.filter((s) => !recent.has(s));
    const source = fresh.length ? fresh : pool;
    const angle = source[Math.floor(Math.random() * source.length) % source.length];
    const keep = Math.max(0, Math.min(4, pool.length - 1));
    hist[key] = [...(Array.isArray(hist[key]) ? hist[key] : []), angle].slice(-keep);
    this.#state.seedHistory = hist;
    return composeOpenerBrief([angle]);
  }

  /** 跨天了就把三个计数清零 */
  #rollDate() {
    const today = formatDate(new Date());
    if (this.#state.date !== today) {
      this.#state.date = today;
      this.#state.count = 0;
      this.#state.ownerCount = 0;
      this.#state.otherCount = 0;
      this.#save();
    }
  }

  #countFor(tier) {
    return Number(tier === 'owner' ? this.#state.ownerCount : this.#state.otherCount) || 0;
  }

  #bump(tier) {
    if (tier === 'owner') this.#state.ownerCount = this.#countFor('owner') + 1;
    else this.#state.otherCount = this.#countFor('other') + 1;
    // count 留着当总计数，方便看日志
    this.#state.count = (Number(this.#state.count) || 0) + 1;
  }

  #markSent(key) {
    if (!this.#state.last) this.#state.last = {};
    this.#state.last[key] = Date.now();
  }

  #save() {
    try {
      saveJson(this.#stateFile, this.#state);
    } catch (err) {
      this.#logger?.warn?.(`[proactive] 状态保存失败: ${err?.message || err}`);
    }
  }

  /** 今天各档发了多少（排查用） */
  stats() {
    return {
      date: this.#state.date,
      owner: this.#countFor('owner'),
      other: this.#countFor('other'),
      total: Number(this.#state.count) || 0,
    };
  }
}

function formatDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/**
 * 生成主动搭话的提示词片段（交给 agent 正常生成，不另调模型）。
 *
 * brief 只描述「往哪个方向想、用什么口吻」，绝不能让模型当成现成句子复述。
 * 之前把「最近睡得怎么样」这类具体话题给模型，它十个字就照抄回来，
 * 每次主动开口都像同一张问卷。这里改成抽象方向 + 随机表达要求 + 明确禁句。
 */
export function proactivePrompt(brief, { lastMessage, thought, recentOpeners } = {}) {
  const parts = [
    '【现在你想主动找 ta 说句话】',
    '不是回复，是隔了一阵你突然想开口。别把它当成开场白任务。',
    '',
    '这次的方向（只是方向，不是台词，不许照抄、不许换词复述）：',
    String(brief || SEEDS[0]),
  ];
  if (thought) {
    parts.push(`你心里一直憋着想说的：${String(thought).slice(0, 80)}（能顺着说就顺，不合适就忽略，别复述）`);
  }
  if (lastMessage) {
    parts.push(`你们上次聊到：${String(lastMessage).slice(0, 60)}（能接就接，不接也行，别硬提）`);
  }
  if (Array.isArray(recentOpeners) && recentOpeners.length) {
    parts.push(`最近主动说过：${recentOpeners.slice(-3).join(' / ')}。换种说法、换个句式，别重复。`);
  }
  parts.push(
    '',
    '写成什么样：',
    '- 像 QQ 上随手给熟人发的一条，不像开场白，不像客服。不要打招呼，不自我介绍，不解释为什么发消息。',
    '- 绝不用这些套话：在吗、在干嘛、在忙什么、吃了吗、吃的什么、最近怎么样、最近还好吗、睡了吗、睡得怎么样、最近累不累、忙不忙、突然想起你/想起你了、想找个人说说话、今天天气、周末打算。',
    '- 不要每次都以问句结尾。可以只是陈述、半句话、吐槽、一个怪问题；也可以问，但要具体、有画面、带一点你自己的判断。',
    '- 不超过 25 个字，越短越好，只发一条。不要加引号、括号、表情注解、Markdown、话题标签。',
    '- 口语，可省主语、可用语气词和半截话。别用「呀/呢」装可爱，别强行撒娇，别用「嘿嘿/哈哈」凑气氛。',
    '- 直接给正文；不解释思路，不提 AI / 模型 / 提示词 / 角色设定。',
    '- 上面给的方向只是灵感，不贴合此刻的感觉就按你自己的感觉写，别硬套。',
  );
  return parts.join('\n');
}
