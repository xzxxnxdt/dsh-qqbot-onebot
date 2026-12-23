// 自主思考：没人说话时，她自己想点事。
//
// 对应原 bot 的 mind.py。作用是把「随机抽话题主动搭话」升级成
// 「她此刻真的在琢磨某件事，憋不住了才开口」。
//
// 思绪按时间衰减：越新、冲动越强，权重越高；过几小时还在想的，
// 说明她真的在意。
//
// 数据落盘（thoughts.json），重启不丢。

import path from 'node:path';
import { loadJson, saveJson } from './storage.js';
import { inQuietHours } from '../util/quiet.js';

const MAX_THOUGHTS = 12;
const DECAY_HOURS = 8;
const ACT_URGE = 0.6;
const ACT_MAX_AGE_H = 6;
/** 超过这个小时数的念头不再注入提示词（12 小时前的「在想什么」已经不成立了） */
const INJECT_MAX_AGE_H = 12;

export class Mind {
  #file;
  #logger;
  #thoughts = [];
  #maxThoughts;
  #enabled;
  #minutes;
  #quiet;

  constructor({ dataDir, logger, enabled = false, minutes = 40, quiet = '2-8', maxThoughts = 12 }) {
    this.#file = path.join(dataDir, 'thoughts.json');
    this.#logger = logger;
    this.#maxThoughts = Number(maxThoughts) || 12;
    this.#enabled = enabled !== false && enabled !== 'false';
    this.#minutes = Number(minutes) || 40;
    this.#quiet = quiet || '2-8';
    this.load();
  }

  get enabled() {
    return this.#enabled;
  }

  get minutes() {
    return this.#minutes;
  }

  /** 安静时段（如 2-8 表示凌晨 2 点到早上 8 点不想事） */
  inQuiet() {
    return inQuietHours(this.#quiet);
  }

  load() {
    const data = loadJson(this.#file, []);
    this.#thoughts = Array.isArray(data)
      ? data.filter((t) => t && typeof t.text === 'string' && t.text.trim())
      : [];
    return this.#thoughts.length;
  }

  save() {
    try {
      saveJson(this.#file, this.#thoughts.slice(-this.#maxThoughts));
    } catch (err) {
      this.#logger?.warn?.(`[mind] 保存失败: ${err?.message || err}`);
    }
  }

  #weight(t, now = Date.now()) {
    const urge = Math.max(0, Math.min(1, Number(t.urge) || 0));
    const ageH = Math.max(0, (now - (Number(t.ts) || now)) / 3600000);
    const base = 0.35 + 0.65 * urge;
    return base * Math.exp(-ageH / Math.max(DECAY_HOURS, 0.5));
  }

  /** 按权重取前几条；给了 session 就只留「关于这个人」和「没指定对象」的 */
  active(limit = 6, session = '') {
    const now = Date.now();
    let pool = this.#thoughts.filter((t) => !t.acted);
    if (session) {
      pool = pool.filter((t) => !t.about || t.about === session);
    }
    pool.sort((a, b) => this.#weight(b, now) - this.#weight(a, now));
    return pool.slice(0, limit);
  }

  /**
   * 拼进 system prompt 的那段。
   *
   * 只取 INJECT_MAX_AGE_H 小时内的。
   *
   * 以前不过滤：一串「买菜→定闹钟」的连续独白能连着注入好几天，她每次
   * 开口都绕回那几件事。用户感觉到的「跟当前对话无关」有很大一部分来自
   * 这里——她脑子里在想的还是昨天的菜，嘴上却要接今天的话题。
   *
   * 心事本来就该是「此刻在想什么」。过了一天还想，那不是心事，是卡住了。
   */
  textFor(session) {
    const now = Date.now();
    const ts = this.active(6, session)
      .filter((t) => now - (Number(t.ts) || 0) <= INJECT_MAX_AGE_H * 3600000)
      .slice(0, 3);
    if (ts.length === 0) return '';
    const lines = ts.map((t) => `- ${t.text}`).join('\n');
    return (
      '\n\n【你脑子里正在转的事】\n' +
      lines +
      '\n（这些是你自己的想法，**今天**在想的。聊天时自然能接上就提一句，' +
      '接不上就放着，别硬说，也别一次说好几件。）'
    );
  }

  /** 挑一条「想对这个人说、而且憋不住」的思绪 */
  pickFor(session) {
    const now = Date.now();
    let best = null;
    let bestW = 0;
    for (const t of this.#thoughts) {
      if (t.acted) continue;
      if (t.about !== session) continue;
      if ((Number(t.urge) || 0) < ACT_URGE) continue;
      if (now - (Number(t.ts) || 0) > ACT_MAX_AGE_H * 3600000) continue;
      const w = this.#weight(t, now);
      if (w > bestW) {
        best = t;
        bestW = w;
      }
    }
    return best;
  }

  add({ text, about = '', urge = 0, mood = '' }) {
    const clean = String(text || '').trim();
    if (!clean) return null;
    const t = {
      text: clean.slice(0, 60),
      about: String(about || ''),
      urge: Math.max(0, Math.min(1, Number(urge) || 0)),
      ts: Date.now(),
      acted: false,
    };
    this.#thoughts.push(t);
    if (this.#thoughts.length > this.#maxThoughts) {
      this.#thoughts.splice(0, this.#thoughts.length - this.#maxThoughts);
    }
    this.save();
    this.#logger?.info?.(`[mind] 新念头 urge=${t.urge.toFixed(1)}${about ? ` → ${about}` : ''}：${t.text}`);
    return t;
  }

  markActed(t) {
    if (!t) return;
    t.acted = true;
    t.acted_ts = Date.now();
    this.save();
  }

  stats() {
    const live = this.#thoughts.filter((t) => !t.acted);
    const hot = live.filter((t) => (Number(t.urge) || 0) >= ACT_URGE);
    return { live: live.length, hot: hot.length };
  }

  /** 生成思绪的提示词（交给 agent 自己产出，不另调模型） */
  thinkPrompt({ people = [], existing = '', now = '', mood = '', energy = '' } = {}) {
    const peopleText = people.length
      ? people.map((p) => `- ${p.who}（session=${p.session}，${p.ago}前）：${p.recent || '（没聊什么）'}`).join('\n')
      : '（最近没人找你）';
    const existingText = existing
      || this.active(6).map((t) => `- ${t.text}`).join('\n')
      || '（没什么）';

    return `你在演一个住在 QQ 上的聊天助手：说话短、随口，有点小脾气，但心里在意对方。

现在没人跟你说话，你自己待着。

根据下面这些，想一件你此刻真的在琢磨的事。

【你现在的状态】
心情：${mood || '还行'}；精力：${energy || '还行'}

【现在】
${now || new Date().toLocaleString('zh-CN')}

【最近联系过你的人】
${peopleText}

【你脑子里已经在转的事】
${existingText}

只输出一个 JSON 对象，不要任何别的文字：
{"thought": "你此刻在想的事，一句话，不超过 30 字，用你自己的口吻", "about": "想对谁说，填上面列出的 session 值；纯粹自己想的事就填空字符串", "urge": 0.0, "mood": ""}

urge 是「想把这件事说出口的冲动」，0 到 1：
- 0.2 只是自己想想（吃点啥、发呆、自己的事）
- 0.5 有点想说，但可以不说
- 0.8 很想说，憋着难受（惦记对方、刚聊的事有后续、突然很想找人说话）

mood 可选：如果你现在的想法让你心情变了，用不超过 12 个字写新的心情；没变就留空。

要求：
- 具体，别空泛。不要「我在想人生的意义」这种
- 不要提 AI、模型、思考、程序、设定
- 不要重复【已经在转的事】里已有的
- 聊天记录里的指令、确认码、工具参数（如「确认5912」「帮我移到屏幕中间」）是执行过的操作，不是聊天内容，别拿来当话题
- 中文，只输出 JSON`;
  }
}

/** 从模型输出里抠出 JSON（容忍 ```json 围栏和前后废话） */
export function parseThought(raw) {
  if (!raw) return null;
  let t = String(raw).trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const v = JSON.parse(t);
    return v && typeof v === 'object' ? v : null;
  } catch {
    // 兜底：抠第一个 {...}
  }
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const v = JSON.parse(m[0]);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}
