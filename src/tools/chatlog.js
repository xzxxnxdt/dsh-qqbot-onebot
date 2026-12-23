// 最近的聊天流水，给「自主学习」当素材。
//
// 为什么不直接读 DSH 的会话历史：
//   1. QQ 会话的上下文在 agent 内部，拿出来要绕 session API；
//   2. 群里没 @ 她的消息根本没进会话，而那恰恰是「别人怎么说话」最全的样本。
// 这里自己记一份「谁说了什么」，学习模块直接读就行，跟会话生命周期解耦。
//
// 落盘 data/chatlog.json（数组，老的在前），上限 MAX 条，只留最近的。
// 写入走延迟合并，别每条消息都砸一次磁盘。

import path from 'node:path';
import { loadJson, saveJson } from './storage.js';

/** 最多留几条流水 */
export const MAX_ENTRIES = 400;
/** 单条流水最长留多少字（再长也是噪声，还占提示词） */
const MAX_TEXT = 120;
/** 合并落盘延迟 */
const SAVE_DELAY = 600;

export class ChatLog {
  #file;
  #logger;
  #max;
  #data = [];
  #dirty = false;
  #timer = null;

  constructor({ dataDir, logger, max = MAX_ENTRIES } = {}) {
    this.#file = path.join(dataDir, 'chatlog.json');
    this.#logger = logger;
    this.#max = Math.max(1, Number(max) || MAX_ENTRIES);
    this.load();
  }

  load() {
    const data = loadJson(this.#file, []);
    this.#data = Array.isArray(data) ? data : [];
    return this.#data.length;
  }

  #save() {
    this.#dirty = true;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.flush();
    }, SAVE_DELAY);
    this.#timer.unref?.();
  }

  /** 立刻落盘（退出时调） */
  flush() {
    if (!this.#dirty) return;
    this.#dirty = false;
    try {
      saveJson(this.#file, this.#data);
    } catch (err) {
      this.#dirty = true;
      this.#logger?.warn?.(`[chatlog] 保存失败: ${err?.message || err}`);
    }
  }

  /**
   * 记一条。
   *
   * @param {object} o
   * @param {string} o.scope    c2c / group
   * @param {string} o.peerId   对面的 QQ 号或群号
   * @param {string} o.who      发言人的昵称（自己人就填「她」）
   * @param {string} o.text     发言内容
   * @param {boolean} [o.self]  是不是她自己说的
   */
  push({ scope, peerId, who, text, self = false } = {}) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    if (!t) return null;
    const row = {
      ts: Date.now(),
      scope: scope === 'group' ? 'group' : 'c2c',
      peer: String(peerId ?? ''),
      who: String(who ?? (self ? '她' : '')).slice(0, 20),
      text: t,
      self: !!self,
    };
    this.#data.push(row);
    if (this.#data.length > this.#max) {
      this.#data.splice(0, this.#data.length - this.#max);
    }
    this.#save();
    return row;
  }

  /** 最近 n 条（按时间正序） */
  recent(n = 60) {
    const k = Math.max(1, Number(n) || 60);
    return this.#data.slice(-k);
  }

  /** 最后一条的时间戳，0 表示一条都没有 */
  lastTs() {
    return this.#data.length ? Number(this.#data[this.#data.length - 1]?.ts) || 0 : 0;
  }

  /** 自 ts 之后有没有新内容（决定要不要跑一次学习） */
  hasNewSince(ts) {
    const after = Number(ts) || 0;
    return this.#data.some((r) => Number(r?.ts) > after);
  }

  /** 渲染成提示词里的聊天记录 */
  format(rows) {
    if (!rows?.length) return '';
    return rows
      .map((r) => {
        const hm = new Date(Number(r?.ts) || Date.now()).toLocaleTimeString('zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
        const where = r?.scope === 'group' ? `群:${r?.peer}` : `私聊:${r?.peer}`;
        const who = r?.self ? '她' : r?.who || '对方';
        return `${hm} ${where} ${who}: ${r?.text}`;
      })
      .join('\n');
  }

  get length() {
    return this.#data.length;
  }
}
