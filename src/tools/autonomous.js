// 自主活动：没人找她的时候，她自己决定去干点什么。
//
// 跟 mind.js 的分工：
//   mind   = 「我现在在想什么」——纯念头，不落地
//   action = 「我想干这件事」——真的去干，用工具
//
// 为什么要单独一层：念头不落地就永远只是话。她想「好想去看看那家店」，
// 现在只能说出来；有了这层，她真能打开手机去看。这才是「有自主想法」。
//
// 三层决策：
//   1. 想不想动（概率 + 冷却 + 安静时段 + 今天已经动过几次）
//   2. 想干什么（让模型从能力清单里挑一件，带上她的念头和记忆）
//   3. 干成了没有（跑一轮 agent，让她自己调工具；有回合和时长上限）
//
// 安全边界：
//   - 只能在白名单 App 里玩，动钱/动消息/删东西要主人点头
//   - 一天最多几次、每次最多几分钟，超了就收手
//   - 静默时段不打扰（跟 mind 共用一套）
//   - 全程记日志，事后能查她干了什么

import path from 'node:path';
import { loadJson, saveJson } from './storage.js';
import { inQuietHours } from '../util/quiet.js';

/** 今天动过几次最多留几天记录 */
const KEEP_DAYS = 7;

/**
 * 能自主做的事。
 *
 * 刻意都是「看看、逛逛」这种没副作用的。发消息、买东西、删东西不在这里——
 * 那些要走主人确认，不能由她自己发起。
 */
export const ACTIONS = {
  browse_phone: {
    label: '翻手机',
    weight: 30,
    prompt:
      '打开手机上某个 App 随便看看。可以先 android_ui 看一眼现在是什么界面，' +
      '再决定要不要打开别的 App。看到有意思的记下来，回来跟主人说。',
  },
  look_screen: {
    label: '看一眼屏幕',
    weight: 15,
    prompt: '看一眼手机现在是什么样（android_screen），跟自己猜的差多少。',
  },
  search_curious: {
    label: '查点好奇的',
    weight: 25,
    prompt:
      '有件事一直想弄明白，去网上查查。查到了用自己的话说出来，别照抄。',
  },
  recall: {
    label: '翻旧账',
    weight: 15,
    prompt:
      '想想跟主人以前聊过的事，挑一件出来琢磨。想通了可以记一条（memo），' +
      '或者下次聊天时提起来。',
  },
  idle_think: {
    label: '发呆',
    weight: 15,
    prompt: '什么也不干，就想点事。想到什么记在心里，不用说出来。',
  },
};

const KINDS = Object.keys(ACTIONS);

/** 按权重抽一个（简单的加权随机） */
export function pickAction(rng = Math.random) {
  const total = KINDS.reduce((s, k) => s + ACTIONS[k].weight, 0);
  let r = rng() * total;
  for (const k of KINDS) {
    r -= ACTIONS[k].weight;
    if (r <= 0) return k;
  }
  return KINDS[KINDS.length - 1];
}

/** 挑一件她能干、而且现在干得了的事 */
export function feasibleActions({ android = false } = {}) {
  return KINDS.filter((k) => {
    if (!android && (k === 'browse_phone' || k === 'look_screen')) return false;
    return true;
  });
}

export class Autonomous {
  #file;
  #logger;
  #data = { days: {}, lastAt: 0, log: [] };

  constructor({ dataDir, logger } = {}) {
    this.#file = path.join(dataDir, 'autonomous.json');
    this.#logger = logger;
    this.load();
  }

  load() {
    const d = loadJson(this.#file, {});
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      this.#data = {
        days: d.days && typeof d.days === 'object' ? d.days : {},
        lastAt: Number(d.lastAt) || 0,
        log: Array.isArray(d.log) ? d.log : [],
      };
    }
    return this.#data.log.length;
  }

  save() {
    try {
      saveJson(this.#file, this.#data);
    } catch (err) {
      this.#logger?.warn?.(`[auto] 保存失败: ${err?.message || err}`);
    }
  }

  #today() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /** 今天已经动过几次 */
  countToday() {
    const row = this.#data.days[this.#today()];
    return Number(row?.count) || 0;
  }

  /** 距上次活动过了多久（小时） */
  hoursSinceLast() {
    if (!this.#data.lastAt) return 999;
    return (Date.now() - this.#data.lastAt) / 3600000;
  }

  /**
   * 现在该不该自己动一下。
   *
   * 分开判定，返回原因方便排查——「为什么她不自己动」是最常问的问题，
   * 光返回 false 没法定位。
   */
  shouldAct({ enabled = true, chance = 0.1, maxPerDay = 3, cooldownHours = 2, quiet = '2-8' } = {}) {
    if (!enabled) return { go: false, why: '自主活动是关着的' };
    if (inQuietHours(quiet)) return { go: false, why: `安静时段（${quiet}）` };
    const n = this.countToday();
    if (n >= maxPerDay) return { go: false, why: `今天已经动过 ${n} 次，够了` };
    const h = this.hoursSinceLast();
    if (h < cooldownHours) return { go: false, why: `距上次才 ${h.toFixed(1)} 小时，还没到 ${cooldownHours} 小时` };
    if (Math.random() >= chance) return { go: false, why: `这轮没抽中（${Math.round(chance * 100)}% 概率）` };
    return { go: true, why: `抽中了（今天第 ${n + 1} 次）` };
  }

  /** 记一次活动 */
  record({ kind, thought = '', ok = true, detail = '' } = {}) {
    const day = this.#today();
    const row = this.#data.days[day] ?? { count: 0 };
    row.count = (Number(row.count) || 0) + 1;
    this.#data.days[day] = row;
    this.#data.lastAt = Date.now();
    this.#data.log.push({
      ts: Date.now(),
      kind,
      label: ACTIONS[kind]?.label ?? kind,
      thought: String(thought || '').slice(0, 80),
      ok: !!ok,
      detail: String(detail || '').slice(0, 300),
    });
    // 只留最近 7 天 + 最多 200 条
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    this.#data.log = this.#data.log.filter((e) => (Number(e?.ts) || 0) > cutoff).slice(-200);
    for (const d of Object.keys(this.#data.days)) {
      const t = Date.parse(`${d}T00:00:00`);
      if (Number.isFinite(t) && t < cutoff) delete this.#data.days[d];
    }
    this.save();
  }

  recent(n = 10) {
    return this.#data.log.slice(-Math.max(1, Number(n) || 10));
  }

  /** 给模型看的「她最近自己干过什么」 */
  textFor() {
    const rows = this.recent(5);
    if (!rows.length) return '';
    const lines = rows
      .map((r) => {
        const hm = new Date(r.ts).toLocaleString('zh-CN', {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
        return `- ${hm} ${r.label}${r.thought ? `（当时想的是「${r.thought}」）` : ''}`;
      })
      .join('\n');
    return `\n\n【你最近自己干过的事】\n${lines}\n（这些是你自己跑去干的，不是别人让你干的。聊天时自然能提就提一句。）`;
  }

  /**
   * 让她挑一件想干的事。
   *
   * 返回 { kind, prompt } —— prompt 是给 agent 的指令，不是给人看的。
   */
  planAction({ thought = '', android = false, rng = Math.random } = {}) {
    const pool = feasibleActions({ android });
    if (!pool.length) return null;
    // 念头里提到手机/看/翻，就优先给手机类的事
    const wantsPhone = /手机|屏幕|看|翻|逛|App|app/i.test(thought);
    const filtered = wantsPhone ? pool.filter((k) => k.startsWith('browse') || k.startsWith('look')) : pool;
    const use = filtered.length ? filtered : pool;

    const total = use.reduce((s, k) => s + ACTIONS[k].weight, 0);
    let r = rng() * total;
    let kind = use[use.length - 1];
    for (const k of use) {
      r -= ACTIONS[k].weight;
      if (r <= 0) {
        kind = k;
        break;
      }
    }
    return { kind, label: ACTIONS[kind].label, prompt: ACTIONS[kind].prompt };
  }
}

/**
 * 拼给 agent 的指令。
 *
 * 写法上要让她「像自己想去」而不是「被叫去做任务」——
 * 后者会让她说话变成汇报腔，那就没意思了。
 */
export function actionPrompt({ kind, thought, android = false } = {}) {
  const def = ACTIONS[kind] ?? ACTIONS.idle_think;
  const bits = [
    '（没人找你，你自己待着，想干点什么就干。）',
    thought ? `你脑子里正转着这件事：${thought}` : '',
    `你想做的是：${def.label}。${def.prompt}`,
    android
      ? '手机是连着的，你能看屏幕、能点、能翻。想用就用，别问。'
      : '手机没连上，只能用电脑这边的东西（查东西、记事、想事）。',
    '干完用一两句话说说你干了啥、看到什么。像跟人闲聊，不要写报告。',
    '要是中途发现没意思，可以停下，不用硬撑。',
  ];
  return bits.filter(Boolean).join('\n');
}

export { KINDS };
