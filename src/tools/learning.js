// 自主学习：她自己攒下来的流行语、梗、口癖、别人的说话方式。
//
// 两条路子，互相补：
//   1. 聊天当中她注意到什么，当场调 qq_learn 记一条（快，但依赖她想起来）
//   2. 定时扫一遍最近的聊天流水，让模型把新冒出来的东西抽出来（自主，不靠自觉）
// 第二条才是「她自己在学」——没人叫她学，她看着记录就学会了。
//
// 学到的东西拼进 system prompt 的【你学到的】，下次说话自然带得上。
//
// 为什么要过期清理：语言是会烂掉的，梗尤其。一个梗火三个月就没人说了，
// 还留在提示词里她就会开始说怪话。所以 45 天没再见到的条目直接扔，
// 总量和单项数量也都有上限，不然提示词会被词表吃掉。

import path from 'node:path';
import { loadJson, saveJson } from './storage.js';

/** 最多留几条（新旧混在一起） */
export const MAX_ITEMS = 60;
/** 单个类别最多留几条 */
export const MAX_PER_KIND = 24;
/** 多久没见就算过时 */
export const STALE_MS = 45 * 24 * 3600 * 1000;

/** 类别 → 提示词里的小标题 */
const KIND_LABEL = {
  slang: '梗/流行语',
  tone: '口癖/语气',
  phrase: '好用的说法',
  person: '谁说话的习惯',
};

const KINDS = Object.keys(KIND_LABEL);

const LEN = { item: 20, meaning: 60, example: 40, from: 24 };

/**
 * 「说法」类学的是短句式，一整句具体的话不是说法。
 *
 * 为什么单独卡这一条：模型经常把「她自己说过的一整句」当成 phrase 抽出来，
 * 记下来她就会开始复读自己。提示词里已经说了不要，但模型会漏，
 * 这里再兜一道底——长度是最省事的判据（真正常用的说法都很短）。
 */
const MAX_PHRASE_LEN = 12;

/**
 * 绝对不许学进来的说法。
 *
 * 提示词里已经写了规则，但模型不一定照做——「上次问过了啊」就是被删掉之后
 * 又自动学回来的（从聊天记录里重新扫到）。这类东西一旦学进去，她会真的
 * 拿它去嫌弃提问的人，属于会直接破坏对话的坑，所以在代码里拦死。
 */
const BLOCKED = [
  /上次(问|说)过/,        // 抱怨她重复提问
  /又(来|说|问)了/,        // 嫌对方啰嗦
  /说(了)?多少遍/,         // 同上
  /你(怎么|又)(还|老)/,    // 指责句式
  /那件事|上次那个|你懂的/, // 悬空指代，她接不住
];

function clean(v, max) {
  return String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export class Learning {
  #file;
  #logger;
  #data = { items: [], lastLearn: 0 };

  constructor({ dataDir, logger } = {}) {
    this.#file = path.join(dataDir, 'learning.json');
    this.#logger = logger;
    this.load();
  }

  load() {
    const data = loadJson(this.#file, {});
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      this.#data = {
        items: Array.isArray(data.items) ? data.items : [],
        lastLearn: Number(data.lastLearn) || 0,
      };
    } else {
      this.#data = { items: [], lastLearn: 0 };
    }
    return this.#data.items.length;
  }

  save() {
    try {
      saveJson(this.#file, this.#data);
    } catch (err) {
      this.#logger?.warn?.(`[learning] 保存失败: ${err?.message || err}`);
    }
  }

  /** 上次扫描到哪了 */
  get lastLearn() {
    return Number(this.#data.lastLearn) || 0;
  }

  set lastLearn(ts) {
    this.#data.lastLearn = Number(ts) || Date.now();
    this.save();
  }

  get count() {
    return this.#data.items.length;
  }

  #norm(item) {
    return String(item ?? '')
      .toLowerCase()
      .replace(/[\s"'「」『』【】()（）,，。.!！?？~～\-_]/g, '');
  }

  /**
   * 记一条学到的东西。
   *
   * @param {object} o
   * @param {string} [o.kind]     slang / tone / phrase / person，不认识就当 slang
   * @param {string} o.item       学到的词或说法
   * @param {string} [o.meaning]  什么意思
   * @param {string} [o.example]  原话里怎么用的
   * @param {string} [o.from]     从谁那儿学的
   * @returns {object|null} 新条目；重复或没内容返回 null
   */
  add({ kind, item, meaning, example, from } = {}) {
    const it = clean(item, LEN.item);
    if (!it) return null;
    // 黑名单兜底：提示词说了不许学，但模型不一定听。
    // 这几类学进去会直接导致她说话出问题，宁可在代码里拦死。
    if (BLOCKED.some((re) => re.test(it))) {
      this.#logger?.info?.(`[learning] 拦下不该学的：${it}`);
      return null;
    }
    const k = KINDS.includes(String(kind)) ? String(kind) : 'slang';
    // 「说法」类学的是短句式；一整句具体的话不是说法，模型抽错了就在这儿丢掉
    if ((k === 'phrase' || k === 'person') && it.length > MAX_PHRASE_LEN) return null;
    const key = this.#norm(it);

    // 同一个词学过就只更新一下时间和解释，不重复占位
    const dup = this.#data.items.find((e) => this.#norm(e?.item) === key);
    if (dup) {
      dup.ts = Date.now();
      const m = clean(meaning, LEN.meaning);
      if (m) dup.meaning = m;
      this.save();
      return null;
    }

    const entry = {
      id: `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`,
      kind: k,
      item: it,
      meaning: clean(meaning, LEN.meaning),
      example: clean(example, LEN.example),
      from: clean(from, LEN.from),
      ts: Date.now(),
    };
    this.#data.items.push(entry);
    this.prune();
    this.save();
    this.#logger?.info?.(`[learning] 学到 [${KIND_LABEL[k]}] ${it}`);
    return entry;
  }

  /** 批量记（定时扫描用），返回真正记下来的条数 */
  addMany(list) {
    let n = 0;
    for (const e of Array.isArray(list) ? list : []) {
      if (!e || typeof e !== 'object') continue;
      if (this.add(e)) n += 1;
    }
    return n;
  }

  /** 忘掉一条 */
  remove(id) {
    const key = String(id ?? '');
    const before = this.#data.items.length;
    this.#data.items = this.#data.items.filter((e) => String(e?.id) !== key);
    const gone = before - this.#data.items.length;
    if (gone) this.save();
    return gone;
  }

  /** 按文字找着删（她记错了词的时候用得上） */
  removeByText(text) {
    const key = this.#norm(text);
    if (!key) return 0;
    const before = this.#data.items.length;
    this.#data.items = this.#data.items.filter((e) => this.#norm(e?.item) !== key);
    const gone = before - this.#data.items.length;
    if (gone) this.save();
    return gone;
  }

  list() {
    return this.#data.items.slice();
  }

  /** 过期 + 超量清理。返回删了几条。 */
  prune() {
    const cutoff = Date.now() - STALE_MS;
    const before = this.#data.items.length;
    // 注意括号：`Number(e?.ts) || 0 > cutoff` 会被解析成 `x || (0 > cutoff)`，全留。
    let items = this.#data.items.filter((e) => (Number(e?.ts) || 0) > cutoff);

    // 单项类别上限：同类里留最新的
    const byKind = new Map();
    for (const e of items) {
      const arr = byKind.get(e.kind) ?? [];
      arr.push(e);
      byKind.set(e.kind, arr);
    }
    const kept = [];
    for (const arr of byKind.values()) {
      arr.sort((a, b) => (Number(b?.ts) || 0) - (Number(a?.ts) || 0));
      kept.push(...arr.slice(0, MAX_PER_KIND));
    }
    kept.sort((a, b) => (Number(b?.ts) || 0) - (Number(a?.ts) || 0));
    items = kept.slice(0, MAX_ITEMS);

    this.#data.items = items;
    return before - items.length;
  }

  /**
   * 拼进 system prompt 的那段。
   *
   * 刻意写成「用得上就带上，别硬塞」——学来的东西一旦变成任务，
   * 说话就开始不自然，那就本末倒置了。
   */
  textFor() {
    const items = this.#data.items;
    if (!items.length) return '';

    const groups = new Map();
    for (const e of items) {
      const arr = groups.get(e.kind) ?? [];
      arr.push(e);
      groups.set(e.kind, arr);
    }

    const lines = [];
    for (const kind of KINDS) {
      const arr = groups.get(kind);
      if (!arr?.length) continue;
      lines.push(`〔${KIND_LABEL[kind]}〕`);
      for (const e of arr.slice(0, 12)) {
        const m = e.meaning ? `＝${e.meaning}` : '';
        const x = e.example ? `（例：${e.example}）` : '';
        lines.push(`- 「${e.item}」${m}${x}`);
      }
    }
    if (!lines.length) return '';

    return (
      `\n\n【你学到的】\n${lines.join('\n')}\n` +
      '这些是你自己从聊天里学来的，不是背的。用得上就自然带上，' +
      '别每句都塞、别刻意显摆、别解释这个词什么意思。' +
      '一个梗最多连着用两次，过时的就别再提。'
    );
  }

  /** 扫描用的提示词 */
  prompt({ chat = '', existing = '' } = {}) {
    return `你在帮一个住在 QQ 上的聊天助手整理刚学到的说话方式。ta 说话短、随口，有点小脾气。

下面是一段她和别人的真实聊天记录，「她」是她的发言，其余是别人说的。

【聊天记录】
${chat || '（没什么）'}

【她已经会的】
${existing || '（还没学过什么）'}

从这段记录里挑出她值得学的东西，最多 5 条：
- slang：网络流行语、梗、拼音缩写（yyds / srds / lk / xswl 这种也算），顺手把意思推断出来
- tone：别人的口癖、语气词、惯用句尾
- phrase：别人用起来很顺口的说法、句式（不是一整句具体的话）
- person：某个人说话的习惯（谁、怎么说话）

只输出一个 JSON 对象，不要任何别的文字：
{"learned":[{"kind":"slang","item":"词或说法，不超过 15 字","meaning":"什么意思，不超过 40 字；拿不准就写「不太确定」","example":"原话里怎么用的，不超过 30 字"}]}

要求：
- 只学**别人**的。「她」自己说的话不用学——她本来就会这么说，把她自己的话记下来只会让她开始复读自己。
- 只学「说法」，不学内容。解释某个概念、讲某件事的句子不是要学的东西
  （「聊越久单轮越贵」这种解释性的话就不是）。
- item 必须是短说法（词、短语、句式），超过 15 字的一般不是说法，是具体内容，不要。
- 只挑真新鲜、以后用得上的。已经会的、太普通的（你好、谢谢、吃了、睡了、晚安）不要。
- item 写原样，可以是缩写、错字、口头禅，别改成书面语。
- 别把操作指令、确认码、网址、文件名、工具返回值当成要学的东西。
- 一条都挑不出来就返回 {"learned":[]}。
- 中文，只输出 JSON

**特别重要——下面这类绝对不要学：**
- 抱怨她、嫌她的话（「上次问过了啊」「你又来了」「怎么还是这样」「说了多少遍」）。
  这类是别人在指出她的问题，不是说话方式。学了她会真的开始嫌弃对方，
  或者在对方提问时回一句「上次问过了」——这是实际出过的事故。
- 指代「之前的事」的悬空句（「那件事」「上次那个」「你懂的」）。
  她没有能力接住，学了就会追问不存在的往事。
- 带命令、请求、祈使语气的句子（「去帮我…」「你给我…」）。`;
  }
}

/** 从模型输出里抠 JSON（容忍 ```json 围栏和前后废话） */
export function extractJson(raw) {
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

/** 把模型的扫描结果规整成 Learning.addMany 能吃的形状 */
export function parseLearned(raw) {
  const v = extractJson(raw);
  const list = v?.learned;
  if (!Array.isArray(list)) return [];
  return list
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({
      kind: e.kind,
      item: e.item,
      meaning: e.meaning,
      example: e.example,
    }))
    .filter((e) => String(e.item ?? '').trim());
}
