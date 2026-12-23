// 长期记忆：她记得对方说过的事，也记得跟对方有多熟。
//
// ── 为什么要重写 ────────────────────────────────────────────────
//
// 旧版把「身份」和「他所有的爱好」一起塞进系统提示词，一句话：
//   【你记得他的事】- 玩原神 - 喜欢IG - 电脑配置是12900HX...
//
// 结果是模型手里握着一堆半截记忆，却不知道哪条跟当前话题有关，
// 只能凭印象瞎接——用户一提到某个词，它就把整坨记忆联想进来，
// 说出和当前对话无关的话（「上次聊到那件事」就是这么来的）。
//
// 新版分三层，解决的是同一个问题：**知道「有」和知道「是什么」要分开**。
//
//   第一层 身份卡：跟谁说话、多熟。永远注入，很短。
//   第二层 目录： 记得跟他聊过哪些词。永远注入，只有关键词。
//   第三层 全文： 具体内容。**按需检索**，不进提示词。
//
// 她看得到「原神」这个关键词，但看不到「装在D盘」这个细节。想问的人
// 自然会问，她就调 recall 去查；不该主动提的时候，手里根本没有细节，
// 也就编不出来了。
//
// ── 事实分三类 ──────────────────────────────────────────────────
//
//   pinned  用户明确要求记住的（生日、纪念日、承诺）。永远全文注入。
//   fact    爱好、习惯、配置这类长期稳定的。只进目录。
//   event   有时效的（考试、感冒、明天面试）。带 ttl，过期自动淡出。
//
// 旧数据没有 kind 字段，一律当 fact 处理，向后兼容。
//
// 数据落盘 data/memory.json：
//   { "session": { "facts": [{text, kind, ts, ttl?}], "updated": ts, "count": n } }

import path from 'node:path';
import { loadJson, saveJson } from './storage.js';

/** 最多记多少条事实（老的会被挤掉，避免无限涨） */
const MAX_FACTS = 60;
/** 拼进目录时最多列几个关键词 */
const MAX_INDEX = 14;
/** 每轮最多注入几条事实详情（太多会淹没当前对话） */
const MAX_INJECT = 16;
/** event 类默认活多久（毫秒）：30 天 */
const EVENT_TTL = 30 * 86400000;
/** 拼进提示词时最多带几条 pinned */
const MAX_PINNED = 10;

const KINDS = ['pinned', 'fact', 'event'];

/**
 * 时间戳统一成毫秒。
 *
 * 旧版迁过来的数据用的是**秒**（1792834924.94），本插件自己写的是毫秒。
 * 不归一化的话，秒级时间戳会被当成 1970 年，算出「56 年前」这种鬼话。
 *
 * 判断依据：2026 年的毫秒时间戳是 1.7e12 量级，秒是 1.7e9。
 * 小于 1e11 的一律当秒处理。
 */
function toMs(ts) {
  const n = Number(ts) || 0;
  if (n <= 0) return 0;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

/**
 * 把一条事实归到一个大致类别。
 *
 * 为什么不在目录里直接列「原神、明日方舟、英雄联盟」：
 * 因为那样她看一眼就能回答「他玩什么游戏」，于是**根本不会去 recall**，
 * 答完还会顺嘴补一个不存在的（实测补了个「飞车手游」）。
 *
 * 给类别而不给名词，她只能知道「关于游戏的事我记着」，具体是什么必须查。
 * 这是刻意的信息缺失，不是偷懒。
 */
const CATEGORY_RULES = [
  [/游戏|原神|方舟|王者|英雄联盟|终末地|GTA|PVP|单机|卡关|挂机|抽卡|开团|高难|游戏/, '玩什么游戏'],
  [/电脑|配置|显卡|内存|CPU|笔记本|台式|4060|12900/i, '电脑配置'],
  [/账号|B\s*站|好友码|ID|昵称|叫「|用户名/i, '账号昵称'],
  [/生日|纪念日|岁|年龄/, '生日纪念'],
  [/上班|工作|夜班|店里|饭店|上班|干活|上班/, '工作作息'],
  [/吃|喝|饭|饺子|零食|鸭胗|泡面|咸菜|菜|口味/, '吃喝口味'],
  [/怕|喜欢|讨厌|不爱|在意|介意/, '喜好忌讳'],
  [/说|喊|叫|口癖|话/, '说话习惯'],
  [/情绪|心情|难过|内耗|丧|开心/, '情绪状态'],
  [/考试|面试|生病|感冒|要考|下周|明天|最近/, '近期状况'],
  [/表情包|图|发图/, '常发的东西'],
];

function categoryOf(text) {
  const s = String(text || '');
  for (const [re, name] of CATEGORY_RULES) {
    if (re.test(s)) return name;
  }
  return '其他';
}

export class Memory {
  #file;
  #logger;
  #data = {};

  constructor({ dataDir, logger }) {
    this.#file = path.join(dataDir, 'memory.json');
    this.#logger = logger;
    this.load();
  }

  load() {
    const data = loadJson(this.#file, {});
    this.#data = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    return Object.keys(this.#data).length;
  }

  save() {
    try {
      saveJson(this.#file, this.#data);
    } catch (err) {
      this.#logger?.warn?.(`[memory] 保存失败: ${err?.message || err}`);
    }
  }

  /**
   * sessionKey 兼容层。
   *
   * 本插件自己的 key 长这样：onebot:10000001:c2c:10000002
   * 从旧版迁过来的数据 key 长这样：private:10000002 / group:123456
   *
   * 两种都要能读。查找顺序：
   *   1. 精确匹配（新数据）
   *   2. 换算成旧版的写法再找（迁过来的老数据）
   * 新建时一律用新写法，不再产生老 key。
   */
  #resolveKey(session, create) {
    const key = String(session || '');
    if (!key) return '';

    if (key.startsWith('onebot:')) {
      if (this.#data[key] || create) return key;
      const legacy = this.#legacyKey(key);
      if (legacy && this.#data[legacy]) return legacy;
      return create ? key : '';
    }

    if (this.#data[key] || create) return key;
    return '';
  }

  /** onebot:<selfId>:<scope>:<peerId> → private:<peerId> / group:<peerId> */
  #legacyKey(onebotKey) {
    const parts = String(onebotKey).split(':');
    if (parts.length < 4) return '';
    const scope = parts[parts.length - 2];
    const peer = parts[parts.length - 1];
    if (!peer) return '';
    return `${scope === 'group' ? 'group' : 'private'}:${peer}`;
  }

  /** 某个会话的记忆条目 */
  #entry(session, create = false) {
    const key = this.#resolveKey(session, create);
    if (!key) return undefined;
    let e = this.#data[key];
    if (!e || typeof e !== 'object') {
      if (!create) return undefined;
      e = { facts: [], updated: 0, count: 0 };
      this.#data[key] = e;
    }
    if (!Array.isArray(e.facts)) e.facts = [];
    return e;
  }

  /** 聊一句就 +1，用来算熟悉度 */
  bump(session) {
    const e = this.#entry(session, true);
    if (!e) return;
    e.count = (Number(e.count) || 0) + 1;
    e.updated = Date.now();
    // 不用每句都落盘，太费 IO；save 由调用方在合适时机触发
  }

  /** 一条事实是不是已经过期（只有 event 会过期） */
  #expired(f, now = Date.now()) {
    if (!f || f.kind !== 'event') return false;
    const ttl = Number(f.ttl) || EVENT_TTL;
    return now - toMs(f.ts) > ttl;
  }

  /**
   * 记一条事实。重复的不再记。
   *
   * @param {string} session
   * @param {string} text  内容
   * @param {object} [opts]
   * @param {'pinned'|'fact'|'event'} [opts.kind] 缺省 fact
   * @param {number} [opts.ttl] event 的有效期（毫秒）
   */
  addFact(session, text, { kind = 'fact', ttl } = {}) {
    const clean = String(text || '').trim();
    if (!clean) return null;
    const e = this.#entry(session, true);
    if (!e) return null;

    const k = KINDS.includes(kind) ? kind : 'fact';

    // 已经记过同样的就不重复；但从 fact 升级成 pinned 要允许
    const same = e.facts.find((f) => String(f?.text || '').trim() === clean);
    if (same) {
      if (k === 'pinned' && same.kind !== 'pinned') {
        same.kind = 'pinned';
        delete same.ttl;
        same.ts = Date.now();
        this.save();
        return same;
      }
      return null;
    }

    const fact = { text: clean.slice(0, 160), kind: k, ts: Date.now() };
    if (k === 'event') fact.ttl = Number(ttl) || EVENT_TTL;

    e.facts.push(fact);
    if (e.facts.length > MAX_FACTS) e.facts.splice(0, e.facts.length - MAX_FACTS);
    e.updated = Date.now();
    this.save();
    this.#logger?.info?.(`[memory] 记住 [${k}] ${fact.text}`);
    return fact;
  }

  /** 批量导入（迁移用） */
  importEntry(session, { facts = [], count = 0, updated = 0 } = {}) {
    const e = this.#entry(session, true);
    if (!e) return;
    const seen = new Set(e.facts.map((f) => String(f?.text || '').trim()));
    for (const f of facts) {
      const text = String(f?.text || '').trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      e.facts.push({
        text: text.slice(0, 160),
        kind: KINDS.includes(f?.kind) ? f.kind : 'fact',
        ts: Number(f?.ts) || Date.now(),
      });
    }
    if (e.facts.length > MAX_FACTS) e.facts = e.facts.slice(-MAX_FACTS);
    e.count = Math.max(Number(e.count) || 0, Number(count) || 0);
    e.updated = Math.max(Number(e.updated) || 0, Number(updated) || Date.now());
    this.save();
  }

  /**
   * 按关键词检索。
   *
   * 除了字面匹配，还会把关键词先归到类别再比：查「游戏」能翻出所有跟游戏
   * 有关的事实，哪怕那条写的是「在弄 GTA6」（字面上没有「游戏」两个字）。
   *
   * 宁可多给一条，也别让她查了却查不到——查不到她就会开始编。
   */
  recall(session, keyword, { limit = 10 } = {}) {
    const e = this.#entry(session);
    if (!e) return [];
    const q = String(keyword || '').trim().toLowerCase();
    const now = Date.now();

    const live = e.facts.filter((f) => !this.#expired(f, now));
    if (!q) return live.slice(-limit).map((f) => this.#view(f));

    // 关键词本身属于哪个类别：查「游戏」时连 GTA6 一起给出来
    const qCat = categoryOf(q);

    const hits = live.filter((f) => {
      const t = String(f?.text || '').toLowerCase();
      if (!t) return false;
      if (t.includes(q) || q.includes(t)) return true;
      // 类别相同也算命中
      if (qCat !== '其他' && categoryOf(f.text) === qCat) return true;
      // 双向片段匹配：至少两字重合
      for (let i = 0; i <= q.length - 2; i += 1) {
        if (t.includes(q.slice(i, i + 2))) return true;
      }
      return false;
    });

    return hits
      .sort((a, b) => toMs(b.ts) - toMs(a.ts))
      .slice(0, limit)
      .map((f) => this.#view(f));
  }

  /** 检索结果统一带上「多久以前」，让她知道这条是新的还是旧的 */
  #view(f) {
    const ts = toMs(f?.ts);
    return {
      text: String(f?.text || ''),
      kind: f?.kind || 'fact',
      when: ts ? this.#ago(ts) : '',
    };
  }

  #ago(ts) {
    const d = Math.floor((Date.now() - ts) / 86400000);
    if (d <= 0) return '今天';
    if (d === 1) return '昨天';
    if (d < 7) return `${d}天前`;
    if (d < 30) return `${Math.floor(d / 7)}周前`;
    if (d < 365) return `${Math.floor(d / 30)}个月前`;
    return `${Math.floor(d / 365)}年前`;
  }

  /** 删掉一条（按文字模糊找） */
  forget(session, text) {
    const e = this.#entry(session);
    if (!e) return 0;
    const q = String(text || '').trim().toLowerCase();
    if (!q) return 0;
    const before = e.facts.length;
    e.facts = e.facts.filter((f) => !String(f?.text || '').toLowerCase().includes(q));
    const gone = before - e.facts.length;
    if (gone) {
      e.updated = Date.now();
      this.save();
    }
    return gone;
  }

  /** 这个会话记了几条事实、聊过多少句 */
  stats(session) {
    const e = this.#entry(session);
    const now = Date.now();
    const live = (e?.facts ?? []).filter((f) => !this.#expired(f, now));
    return {
      facts: live.length,
      pinned: live.filter((f) => f.kind === 'pinned').length,
      count: Number(e?.count) || 0,
    };
  }

  /** 「你们的关系」——按聊过的句数决定说话分寸 */
  familiarityText(session) {
    const { count } = this.stats(session);
    let level;
    if (count < 8) level = '刚认识，还客气着，别一上来就损人';
    else if (count < 30) level = '聊过几次，有点熟了，可以开点小玩笑';
    else if (count < 100) level = '挺熟的，可以随便吐槽、互怼';
    else level = '很熟了，说话不用客气，损两句也没事';
    return `\n\n【你们的关系】${level}。`;
  }

  /**
   * 第二层：记忆详情。
   *
   * ── 为什么不是「只给类别、让她自己 recall」────────────────
   *
   * 试过这个方案。实测失败：她一次都没调 recall（日志里零调用），
   * 直接凭印象回答，还编出了「飞车手游」——记忆里根本没这东西。
   *
   * 小模型的工具调用意愿很弱，指望它自觉去查不现实。所以改成
   * **把细节直接给出来，但每条都标上时间**。
   *
   * ── 和旧版的区别 ──────────────────────────────────────
   *
   * 旧版也给全文，但：
   *   1. 没时间标注 → 47 天前的事被当成现在，她说「上次那件事」
   *   2. 没用途约束 → 她把这堆东西当成「该主动提的话题」，硬往外抛
   *
   * 现在每条带「多久以前」，并明确写：这是背景，不是话题清单。
   */
  indexText(session) {
    const e = this.#entry(session);
    if (!e) return '';
    const now = Date.now();
    const live = e.facts.filter((f) => !this.#expired(f, now) && f.kind !== 'pinned');
    if (live.length === 0) return '';

    const cats = [];
    const seen = new Set();
    for (const f of live.slice().reverse()) {
      const c = categoryOf(f.text);
      if (seen.has(c)) continue;
      seen.add(c);
      cats.push(c);
      if (cats.length >= 8) break;
    }

    // 细节按时间倒序，每条标「多久以前」
    const lines = live
      .slice()
      .sort((a, b) => toMs(b.ts) - toMs(a.ts))
      .slice(0, MAX_INJECT)
      .map((f) => {
        const ms = toMs(f.ts);
        const when = ms ? this.#ago(ms) : '';
        const tag = f.kind === 'event' ? '〔一时的事〕' : '';
        return `- ${String(f?.text || '').trim()}${when ? `（${when}）` : ''}${tag}`;
      })
      .join('\n');

    return (
      `\n\n【你记得他的事】${cats.length ? `（${cats.join('、')}）` : ''}\n${lines}\n` +
      '**注意括号里的时间**：「1个月前」的就是很久以前的事，可能早变了，别当成现在。\n' +
      '用法：这是**背景**，不是话题清单。他提到相关的就自然接一句，' +
      '没提到别主动往外抛，也别一次说好几条。\n' +
      '**只说你记得的这几条，不要自己补充**。想不起细节就说「记不清了」。'
    );
  }

  /** 第一层里的 pinned：用户明确要求记住的，全文永远在 */
  pinnedText(session) {
    const e = this.#entry(session);
    if (!e) return '';
    const now = Date.now();
    const pinned = e.facts
      .filter((f) => f.kind === 'pinned' && !this.#expired(f, now))
      .slice(-MAX_PINNED);
    if (pinned.length === 0) return '';
    const lines = pinned.map((f) => `- ${String(f?.text || '').trim()}`).join('\n');
    return `\n\n【他让你记住的】\n${lines}\n（这些是他明确要你记住的，可以直接用。）`;
  }

  /** 一起拼好，给 system prompt 用 */
  textFor(session) {
    return this.pinnedText(session) + this.indexText(session) + this.familiarityText(session);
  }
}

