// memo / remind 两个工具的数据层。
//
// 和原 bot 的 assistant.py 行为保持一致：
//   - memo：id 自增，done 打勾，list 只显示未完成，最多留 300 条
//   - remind：支持「20:30」「明天 8:00」「10分钟后」「周一 9点」等说法
//
// remind 的时间解析是最容易出错的部分，这里是原 bot parse_when 的 JS 版。

import path from 'node:path';
import { loadJson, saveJson } from './storage.js';

const WEEKDAYS = '一二三四五六日';

// ── memo ────────────────────────────────────────────────────

export function makeMemoStore(dataDir) {
  const file = path.join(dataDir, 'memos.json');

  const all = () => {
    const d = loadJson(file, []);
    return Array.isArray(d) ? d : [];
  };
  const save = (items) => saveJson(file, items.slice(-300));

  /** 执行一次 memo 动作，返回给模型看的自然语言结果 */
  return function memo(action, args = {}) {
    const act = String(action || 'list').trim().toLowerCase();
    const text = String(args.text || '').trim();
    const items = all();
    const open = items.filter((m) => !m.done);

    if (act === 'add') {
      if (!text) return '要记什么？你还没说内容。';
      const newId = Math.max(0, ...items.map((m) => Number(m.id) || 0)) + 1;
      items.push({
        id: newId,
        text: text.slice(0, 200),
        done: false,
        ts: Date.now() / 1000,
        day: formatDay(new Date()),
      });
      save(items);
      return `记下了（第 ${newId} 条）：${text.slice(0, 60)}。现在还有 ${open.length + 1} 件事没做。`;
    }

    if (act === 'list') {
      if (items.length === 0) return '本子上是空的，什么都没有。';
      const lines = open.slice(-10).map((m) => `${m.id}. ${m.text}`);
      const done = items.filter((m) => m.done).slice(-3);
      let out = '';
      if (lines.length) out += `还没做的 ${open.length} 件：\n${lines.join('\n')}`;
      if (done.length) {
        out += (out ? '\n' : '') + '最近做完的：' + done.map((m) => `${m.id}.${String(m.text).slice(0, 20)}`).join('、');
      }
      return out || '本子上是空的。';
    }

    if (act === 'done' || act === 'remove') {
      const id = Number(args.id);
      if (!Number.isFinite(id) || id <= 0) {
        return '要给我第几条的编号，比如「第 3 条做完了」。';
      }
      const idx = items.findIndex((m) => Number(m.id) === id);
      if (idx < 0) return `没有第 ${id} 条。`;
      const target = items[idx];
      if (act === 'done') {
        target.done = true;
        target.done_ts = Date.now() / 1000;
        const left = items.filter((m) => !m.done).length;
        save(items);
        return `「${String(target.text).slice(0, 30)}」划掉了。还剩 ${left} 件事。`;
      }
      items.splice(idx, 1);
      save(items);
      return `第 ${id} 条删了。`;
    }

    return 'action 只能是 add / list / done / remove。';
  };
}

function formatDay(d) {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

// ── remind ──────────────────────────────────────────────────

const REL_UNITS = {
  秒: 1,
  秒钟: 1,
  s: 1,
  sec: 1,
  second: 1,
  seconds: 1,
  分: 60,
  分钟: 60,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  小时: 3600,
  个半小时: 5400,
  钟头: 3600,
  h: 3600,
  hour: 3600,
  hours: 3600,
  hr: 3600,
  hrs: 3600,
  天: 86400,
  d: 86400,
  day: 86400,
  days: 86400,
};

/** 把「明天 8:00」这类说法解析成 Date；解析不了抛 Error（msg 是给人看的话） */
export function parseWhen(whenRaw, repeatRaw = '') {
  const raw = String(whenRaw || '').trim();
  if (!raw) throw new Error('没说具体什么时候');

  const s = raw.replace(/：/g, ':').replace(/，/g, ',').replace(/\u3000/g, ' ').trim();
  const now = new Date();
  const repeat = String(repeatRaw || 'none').trim().toLowerCase();

  if (s.includes('昨天') || s.includes('前天')) throw new Error('那是过去了');

  // ── 相对时间：「10分钟后」「半小时后」
  if (/后/.test(s) && !/明天|后天/.test(s)) {
    if (s.includes('半小时') && !/(\d+(?:\.\d+)?)\s*(个半小时|个小时|小时|分钟|分|秒钟|秒|钟头|天)/.test(s)) {
      return { at: new Date(now.getTime() + 1800 * 1000), repeat };
    }
    const rel = s.match(
      /(\d+(?:\.\d+)?)\s*(个半小时|个小时|小时|分钟|分|秒钟|秒|钟头|天|seconds?|minutes?|mins?|hours?|hrs?|days?)/i,
    );
    if (rel) {
      const n = Number(rel[1]);
      const unit = rel[2].toLowerCase();
      const delta = n * (REL_UNITS[unit] ?? 60);
      return { at: new Date(now.getTime() + delta * 1000), repeat };
    }
  }

  // ── 日期基准
  let base = new Date(now);
  let dateExplicit = false;
  if (s.includes('大后天')) {
    base.setDate(base.getDate() + 3);
    dateExplicit = true;
  } else if (s.includes('后天')) {
    base.setDate(base.getDate() + 2);
    dateExplicit = true;
  } else if (s.includes('明天')) {
    base.setDate(base.getDate() + 1);
    dateExplicit = true;
  } else if (s.includes('今天') || s.includes('今晚')) {
    dateExplicit = true;
  }

  // ── 绝对日期 2026-10-26 或 10-26
  const abs = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (abs) {
    base = new Date(Number(abs[1]), Number(abs[2]) - 1, Number(abs[3]));
    dateExplicit = true;
  } else {
    const short = s.match(/(?:^|\s)(\d{1,2})[-/](\d{1,2})(?:\s|$)/);
    if (short) {
      base = new Date(now.getFullYear(), Number(short[1]) - 1, Number(short[2]));
      dateExplicit = true;
    }
  }

  // ── 星期
  const wk = s.match(/(?:周|星期|礼拜)([一二三四五六日天])/);
  if (wk) {
    const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
    const want = map[wk[1]];
    const cur = base.getDay() === 0 ? 7 : base.getDay();
    let diff = want - cur;
    if (diff <= 0) diff += 7;
    base.setDate(base.getDate() + diff);
    dateExplicit = true;
  }

  // ── 时刻
  let hour = null;
  let minute = 0;
  const hm =
    s.match(/(\d{1,2})\s*[:：]\s*(\d{1,2})/) ||
    s.match(/(\d{1,2})\s*[点时]\s*(\d{1,2})?\s*分?/);
  if (hm) {
    hour = Number(hm[1]);
    minute = hm[2] ? Number(hm[2]) : 0;
  } else {
    const cn = s.match(/([一二三四五六七八九十]{1,3})\s*[点时]/);
    if (cn) {
      hour = cnNum(cn[1]);
      minute = 0;
    }
  }

  if (hour === null) {
    throw new Error('没听出具体几点，说个时间比如「明天 8:00」');
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error('这个时间点不对');
  }

  // 「晚上 8 点」= 20 点
  if (/晚上|今晚|夜里|半夜/.test(s) && hour < 12) hour += 12;
  if (/下午/.test(s) && hour < 12) hour += 12;
  if (/中午/.test(s) && hour < 11) hour += 12;

  const at = new Date(base);
  at.setHours(hour, minute, 0, 0);

  // 没说日期且时间已过 → 顺延到明天
  if (!dateExplicit && at.getTime() <= now.getTime()) {
    at.setDate(at.getDate() + 1);
  }
  if (at.getTime() <= now.getTime() && !dateExplicit) {
    throw new Error('这个时间已经过了');
  }

  return { at, repeat };
}

function cnNum(text) {
  const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (text === '十') return 10;
  if (text.startsWith('十')) return 10 + (map[text[1]] ?? 0);
  if (text.includes('十')) {
    const [a, b] = text.split('十');
    return (map[a] ?? 0) * 10 + (b ? map[b] ?? 0 : 0);
  }
  return map[text] ?? 0;
}

export function makeReminderStore(dataDir) {
  const file = path.join(dataDir, 'reminders.json');

  const all = () => {
    const d = loadJson(file, []);
    return Array.isArray(d) ? d : [];
  };
  const save = (items) => saveJson(file, items);

  function add(args) {
    const text = String(args.text || '').trim();
    if (!text) return '要提醒你什么？';
    let parsed;
    try {
      parsed = parseWhen(args.when, args.repeat);
    } catch (err) {
      return err.message;
    }
    const items = all();
    const newId = Math.max(0, ...items.map((m) => Number(m.id) || 0)) + 1;
    items.push({
      id: newId,
      text: text.slice(0, 200),
      at: Math.floor(parsed.at.getTime() / 1000),
      repeat: parsed.repeat,
      created: Math.floor(Date.now() / 1000),
    });
    save(items);
    return `好，${fmtDt(parsed.at)} 提醒你：${text.slice(0, 50)}`;
  }

  function list() {
    const items = all().filter((m) => m.at);
    if (items.length === 0) return '没有定过提醒。';
    items.sort((a, b) => a.at - b.at);
    const lines = items.slice(0, 10).map((m) => {
      const d = new Date(m.at * 1000);
      const rep = m.repeat && m.repeat !== 'none' ? `（${repeatLabel(m.repeat)}）` : '';
      return `${m.id}. ${fmtDt(d)}${rep} ${m.text}`;
    });
    return `定了 ${items.length} 个：\n${lines.join('\n')}`;
  }

  function remove(args) {
    const id = Number(args.id);
    if (!Number.isFinite(id)) return '要给我第几个的编号。';
    const items = all();
    const idx = items.findIndex((m) => Number(m.id) === id);
    if (idx < 0) return `没有第 ${id} 个提醒。`;
    items.splice(idx, 1);
    save(items);
    return `第 ${id} 个提醒删了。`;
  }

  /** 取出所有到点且未触发的提醒 */
  function due(nowSec = Math.floor(Date.now() / 1000)) {
    const items = all();
    const fired = items.filter((m) => m.at && m.at <= nowSec && !m.fired);
    return fired;
  }

  /** 标记已触发 / 按 repeat 排下一次 */
  function markFired(item, nowSec = Math.floor(Date.now() / 1000)) {
    const items = all();
    const target = items.find((m) => Number(m.id) === Number(item.id));
    if (!target) return;

    if (!target.repeat || target.repeat === 'none') {
      target.fired = true;
      // 一次性提醒触发后直接删掉，别留着堆积
      const idx = items.indexOf(target);
      items.splice(idx, 1);
    } else {
      const next = nextRepeat(target, nowSec);
      target.at = next;
      target.fired = false;
    }
    save(items);
  }

  return { add, list, remove, due, markFired, all };
}

function nextRepeat(item, nowSec) {
  const d = new Date(Math.max(item.at, nowSec) * 1000);
  switch (item.repeat) {
    case 'daily':
      d.setDate(d.getDate() + 1);
      break;
    case 'weekdays': {
      d.setDate(d.getDate() + 1);
      while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
      break;
    }
    case 'weekly':
      d.setDate(d.getDate() + 7);
      break;
    default:
      d.setDate(d.getDate() + 1);
  }
  return Math.floor(d.getTime() / 1000);
}

function repeatLabel(r) {
  return { daily: '每天', weekdays: '工作日', weekly: '每周' }[r] || r;
}

export function fmtDt(d) {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi} 周${WEEKDAYS[d.getDay() === 0 ? 6 : d.getDay() - 1]}`;
}
