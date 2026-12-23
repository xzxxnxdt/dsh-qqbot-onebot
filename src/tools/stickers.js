// 表情包：按情绪挑图。
//
// 逻辑照搬原 bot 的 pick_sticker：
//   1. 文件名里的标签 + 视觉模型打的标签，一起参与匹配
//   2. 匹配不上 → 挑「可爱系」的，再不行 → 全库随机
//   3. 最近发过的先排除，避免连发同一张
//
// 与原 bot 的差别：原 bot 用视觉模型自动标注表情包标签（要花 token），
// 这里保留读取已有的 tags.json，但不做自动标注——你原来的 stickers 目录
// 已经标注过一批，直接复用。要新标注可以单独跑脚本。

import path from 'node:path';
import { readdirSync, existsSync } from 'node:fs';
import { loadJson } from './storage.js';

const STICKER_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const CUTE_TAGS = new Set(['可爱', '萌', '软', '甜', '少女', '猫', '女孩', '兽耳', '二次元', '开心']);
const RECENT_MAX = 12;

export class StickerLib {
  #dir;
  #files = [];
  #tags = {};
  #recent = [];

  constructor(stickerDir) {
    this.#dir = stickerDir;
    this.reload();
  }

  get root() {
    return this.#dir;
  }

  get count() {
    return this.#files.length;
  }

  reload() {
    this.#files = [];
    this.#tags = {};

    if (this.#dir && existsSync(this.#dir)) {
      const walk = (dir) => {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            // auto/ 里放的是 tags.json，不进图片池
            walk(full);
          } else if (e.isFile()) {
            const ext = path.extname(e.name).toLowerCase();
            if (STICKER_EXTS.has(ext)) this.#files.push(full);
          }
        }
      };
      walk(this.#dir);
      this.#files.sort();

      // 读视觉标注
      const tagFile = path.join(this.#dir, 'auto', 'tags.json');
      const saved = loadJson(tagFile, {});
      if (saved && typeof saved === 'object') {
        for (const [name, list] of Object.entries(saved)) {
          if (Array.isArray(list)) this.#tags[name] = list.map(String);
        }
      }
    }
    return this.#files.length;
  }

  /** 文件名里的词 + 自动标注，一起作为匹配依据 */
  #tagsOf(file) {
    const stem = path.basename(file, path.extname(file));
    const fromName = stem
      .toLowerCase()
      .split(/[_\-\s.]+/)
      .filter((t) => t && !/^\d+$/.test(t));
    const auto = this.#tags[path.basename(file)] ?? [];
    return [...fromName, ...auto];
  }

  /** 图库里现成的情绪标签统计，用于生成工具描述 */
  topTags(limit = 8) {
    const counts = new Map();
    for (const f of this.#files) {
      const auto = this.#tags[path.basename(f)] ?? [];
      for (const t of auto.slice(0, 3)) {
        counts.set(t, (counts.get(t) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
  }

  /** 按情绪挑一张；返回绝对路径或 null */
  pick(mood) {
    if (this.#files.length === 0) return null;

    const key = String(mood || '').trim().toLowerCase();
    let matched = [];
    if (key) {
      matched = this.#files.filter((f) =>
        this.#tagsOf(f).some((t) => {
          const tl = t.toLowerCase();
          return tl.includes(key) || key.includes(tl);
        }),
      );
    }

    let pool = matched.length > 0
      ? matched
      : this.#files.filter((f) =>
          [...CUTE_TAGS].some((c) => (this.#tags[path.basename(f)] ?? []).includes(c)),
        );
    if (pool.length === 0) pool = this.#files;

    // 排除最近发过的
    let fresh = pool.filter((f) => !this.#recent.includes(f));
    if (fresh.length === 0) {
      fresh = this.#files.filter((f) => !this.#recent.includes(f));
    }
    const choice = pickRandom(fresh.length > 0 ? fresh : pool);
    if (!choice) return null;

    this.#recent.push(choice);
    if (this.#recent.length > RECENT_MAX) this.#recent.shift();
    return choice;
  }
}

function pickRandom(list) {
  if (list.length === 0) return null;
  return list[Math.floor(Math.random() * list.length)];
}
