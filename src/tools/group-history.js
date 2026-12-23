// 群聊历史持久化：重启后还能知道群里刚才在聊什么。
//
// 原 bot 是整个 history.json 落盘（含所有会话的对话历史）。
// DSH 自己已经有 session 持久化（sessionPersistence），
// 所以这里只需要持久化「没触发 agent 的群消息」——那些不进 session 的。
//
// 存储结构：
//   { "<selfId>:<groupId>": [ {name, content, ts}, ... ] }
// 每个群最多留 N 条，超时（默认 6 小时）自动清。

import path from 'node:path';
import { loadJson, saveJson } from './storage.js';

const DEFAULT_MAX = 10;
const DEFAULT_TTL_HOURS = 6;

export class PersistentGroupHistory {
  #file;
  #max;
  #ttlMs;
  #data;
  #dirty = false;
  #saveTimer = null;

  constructor(dataDir, { max = DEFAULT_MAX, ttlHours = DEFAULT_TTL_HOURS } = {}) {
    this.#file = path.join(dataDir, 'group_history.json');
    this.#max = Math.max(0, max);
    this.#ttlMs = ttlHours * 3600 * 1000;
    this.#data = loadJson(this.#file, {});
    if (!this.#data || typeof this.#data !== 'object') this.#data = {};
  }

  #key(selfId, groupId) {
    return `${selfId}:${groupId}`;
  }

  push(selfId, groupId, entry) {
    if (this.#max === 0) return;
    const key = this.#key(selfId, groupId);
    let list = this.#data[key];
    if (!Array.isArray(list)) list = [];

    list.push({ ...entry, ts: entry.ts ?? Date.now() });
    if (list.length > this.#max) list.splice(0, list.length - this.#max);
    this.#data[key] = list;
    this.#scheduleSave();
  }

  take(selfId, groupId) {
    const key = this.#key(selfId, groupId);
    const list = this.#data[key];
    if (!Array.isArray(list)) return [];
    const cutoff = Date.now() - this.#ttlMs;
    return list.filter((e) => (e.ts ?? 0) >= cutoff);
  }

  clear(selfId, groupId) {
    const key = this.#key(selfId, groupId);
    if (this.#data[key]) {
      delete this.#data[key];
      this.#scheduleSave();
    }
  }

  /** 清理所有过期条目 */
  prune() {
    const cutoff = Date.now() - this.#ttlMs;
    let changed = false;
    for (const [key, list] of Object.entries(this.#data)) {
      if (!Array.isArray(list)) {
        delete this.#data[key];
        changed = true;
        continue;
      }
      const kept = list.filter((e) => (e.ts ?? 0) >= cutoff);
      if (kept.length !== list.length) {
        if (kept.length === 0) delete this.#data[key];
        else this.#data[key] = kept;
        changed = true;
      }
    }
    if (changed) this.#scheduleSave();
    return changed;
  }

  #scheduleSave() {
    this.#dirty = true;
    if (this.#saveTimer) return;
    // 攒 3 秒再写，避免每条消息都落盘
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.flush();
    }, 3000);
    this.#saveTimer.unref?.();
  }

  flush() {
    if (!this.#dirty) return;
    this.#dirty = false;
    try {
      saveJson(this.#file, this.#data);
    } catch {
      // 保存失败不影响运行，下次再试
      this.#dirty = true;
    }
  }

  /** 供 proactive 用：最近有过活动的群 */
  activeGroups(sinceMs = 3600 * 1000) {
    const cutoff = Date.now() - sinceMs;
    const result = [];
    for (const [key, list] of Object.entries(this.#data)) {
      if (!Array.isArray(list) || list.length === 0) continue;
      const last = list[list.length - 1];
      if ((last?.ts ?? 0) >= cutoff) {
        const [selfId, groupId] = key.split(':');
        result.push({ selfId, groupId, lastAt: last.ts });
      }
    }
    return result;
  }
}
