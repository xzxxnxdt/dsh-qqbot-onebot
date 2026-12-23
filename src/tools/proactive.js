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

// 主动开口的"由头"。
//
// 这里写的必须是「想聊什么」，不是「要说的那句话」。
// 之前这些条目是祈使句（"问对方今天有没有好好吃饭"），模型会照抄，
// 于是对方收到的就是这句指令原文——她自己不会把它变成人话。
// 现在改成中性的意图描述，配合 thinkPrompt 里「这是话题，不是台词」的说明。
export const SEEDS = [
  '今天吃的什么',
  '现在在忙什么',
  '今天有没有遇到什么特别的事',
  '周末打算怎么过',
  '最近在追的剧或者番',
  '最近睡得怎么样',
  '今天的天气',
  '最近有没有吃到什么好吃的',
  '有点想对方了',
  '对方最近是不是有点累',
  '上次聊到的那件事后来怎么样了',
  '突然想起对方了',
  '对方有没有什么烦心事',
  '想找个人说会儿话',
];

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
    this.#state = loadJson(this.#stateFile, { date: '', count: 0, ownerCount: 0, otherCount: 0, last: {} });
    // 老状态文件只有 count，补上两个分项，免得升级后读不到
    if (this.#state.ownerCount === undefined) this.#state.ownerCount = 0;
    if (this.#state.otherCount === undefined) this.#state.otherCount = 0;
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

    const seed = SEEDS[Math.floor(Math.random() * SEEDS.length)];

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

/** 生成主动搭话的提示词片段（交给 agent 正常生成，不另调模型） */
export function proactivePrompt(seed, { lastMessage } = {}) {
  const parts = [
    '【现在是你在主动开口】',
    '对方安静了一会儿，你想找 ta 说话。',
    // seed 是「想聊什么」，不是「要说的那句话」。之前直接把祈使句 seed
    // 嵌进提示词，模型会照抄，对方收到的就是那句指令原文。必须说清区别。
    `想聊的话题：${seed}`,
    '注意：上面那行只是话题方向，不是你要发的句子。用你自己的话把它说出来。',
    '总长不超过 25 个字，像 QQ 上随口一说。',
    '不要解释你为什么突然说话，不要提 AI，不要一次说两件事。',
    '不要出现「问对方」「想聊」这类 meta 说法，直接说人话。',
    '必须是一句话，不要带任何前缀或标注。',
  ];
  if (lastMessage) {
    parts.push(`你们上次聊到：${String(lastMessage).slice(0, 60)}`);
  }
  return parts.join('\n');
}
