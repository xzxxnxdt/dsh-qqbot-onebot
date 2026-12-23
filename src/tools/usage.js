// token 用量统计：每次对话花了多少 token，累计多少。
//
// 数据来源：DSH 的 assistant/message 事件里带 usage 字段
//   { inputTokens, outputTokens, totalTokens, cacheReadTokens }
// outbound.js 已经在收这个事件了，这里只是把它记下来，别重复监听。
//
// 为什么要单独记账：
//   1. 模型便宜不代表不心疼，一天几百轮下来也不是小数目
//   2. cacheReadTokens 高说明前缀命中好，是优化效果的直接指标
//   3. 她要能回答"今天花了多少"这种问题，得有个持久的地方查
//
// 落盘 data/usage.json，按天分桶，只留最近 30 天。

import path from 'node:path';
import { loadJson, saveJson } from './storage.js';

/** 留多少天 */
const KEEP_DAYS = 30;

function todayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/** 数字好看点：1234567 → 1.23M */
export function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
}

export class Usage {
  #file;
  #logger;
  #data = { days: {} };
  #dirty = false;
  #timer = null;

  constructor({ dataDir, logger } = {}) {
    this.#file = path.join(dataDir, 'usage.json');
    this.#logger = logger;
    this.load();
  }

  load() {
    const d = loadJson(this.#file, {});
    if (d && typeof d === 'object' && !Array.isArray(d) && d.days && typeof d.days === 'object') {
      this.#data = { days: d.days };
    } else {
      this.#data = { days: {} };
    }
    return Object.keys(this.#data.days).length;
  }

  /** 延迟合并落盘，别每轮对话都写一遍磁盘 */
  #scheduleSave() {
    this.#dirty = true;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.flush();
    }, 2000);
    this.#timer.unref?.();
  }

  flush() {
    if (!this.#dirty) return;
    this.#dirty = false;
    try {
      saveJson(this.#file, this.#data);
    } catch (err) {
      this.#dirty = true;
      this.#logger?.warn?.(`[usage] 保存失败: ${err?.message || err}`);
    }
  }

  /**
   * 记一次模型调用的用量。
   *
   * @param {object} usage  DSH 的 usage 字段
   * @returns {object|null} 记下来的那一条
   */
  record(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const input = Number(usage.inputTokens) || 0;
    const output = Number(usage.outputTokens) || 0;
    const total = Number(usage.totalTokens) || input + output;
    const cache = Number(usage.cacheReadTokens) || 0;
    // 全零说明不是真的用量（有些事件带空 usage），别污染统计
    if (input === 0 && output === 0 && total === 0) return null;

    const key = todayKey();
    const day = this.#data.days[key] ?? {
      calls: 0,
      input: 0,
      output: 0,
      total: 0,
      cache: 0,
    };
    day.calls += 1;
    day.input += input;
    day.output += output;
    day.total += total;
    day.cache += cache;
    this.#data.days[key] = day;
    this.#prune();
    this.#scheduleSave();
    return { ...day, date: key };
  }

  /** 只留最近 KEEP_DAYS 天 */
  #prune() {
    const keys = Object.keys(this.#data.days).sort();
    if (keys.length <= KEEP_DAYS) return;
    for (const k of keys.slice(0, keys.length - KEEP_DAYS)) delete this.#data.days[k];
  }

  /** 今天用了多少 */
  today() {
    const key = todayKey();
    const d = this.#data.days[key];
    return d ? { ...d, date: key } : { date: key, calls: 0, input: 0, output: 0, total: 0, cache: 0 };
  }

  /** 最近 n 天汇总（含今天） */
  recent(n = 7) {
    const keys = Object.keys(this.#data.days).sort().slice(-Math.max(1, n));
    const sum = { calls: 0, input: 0, output: 0, total: 0, cache: 0 };
    for (const k of keys) {
      const d = this.#data.days[k];
      if (!d) continue;
      sum.calls += Number(d.calls) || 0;
      sum.input += Number(d.input) || 0;
      sum.output += Number(d.output) || 0;
      sum.total += Number(d.total) || 0;
      sum.cache += Number(d.cache) || 0;
    }
    return { ...sum, days: keys.length };
  }

  /** 全部历史 */
  all() {
    const sum = { calls: 0, input: 0, output: 0, total: 0, cache: 0 };
    for (const d of Object.values(this.#data.days)) {
      sum.calls += Number(d.calls) || 0;
      sum.input += Number(d.input) || 0;
      sum.output += Number(d.output) || 0;
      sum.total += Number(d.total) || 0;
      sum.cache += Number(d.cache) || 0;
    }
    return { ...sum, days: Object.keys(this.#data.days).length };
  }

  /** 按天列出（最近 n 天，从旧到新） */
  byDay(n = 7) {
    return Object.keys(this.#data.days)
      .sort()
      .slice(-Math.max(1, n))
      .map((k) => ({ date: k, ...this.#data.days[k] }));
  }

  /**
   * 给模型看的一段话。
   *
   * 写成「你今天花了这些」而不是表格——她在 QQ 上说话，念表格很怪。
   */
  textFor() {
    const t = this.today();
    const w = this.recent(7);
    if (t.calls === 0 && w.calls === 0) return '';

    const lines = [];
    if (t.calls > 0) {
      const hit = t.total > 0 ? Math.round((t.cache / t.total) * 100) : 0;
      lines.push(
        `今天：${t.calls} 轮对话，共 ${fmtTokens(t.total)} token` +
          `（输入 ${fmtTokens(t.input)}，输出 ${fmtTokens(t.output)}，缓存命中 ${hit}%）`,
      );
    } else {
      lines.push('今天还没说话，零消耗。');
    }
    // 只要窗口里有别的天数就补一行合计。用 w.calls>0 而不是 w.days>1：
    // 今天零消耗但昨天有数据时也该说出来，否则「最近」那行就没了。
    if (w.calls > 0 && w.days > (t.calls > 0 ? 1 : 0)) {
      lines.push(
        `最近 ${w.days} 天：${w.calls} 轮，共 ${fmtTokens(w.total)} token（输入 ${fmtTokens(w.input)}，输出 ${fmtTokens(w.output)}）`,
      );
    }
    return `\n\n【你花掉多少 token】\n${lines.join('\n')}\n（被问到用了多少、费不费钱，照这个说；不用主动汇报。）`;
  }
}

export { KEEP_DAYS, todayKey };
