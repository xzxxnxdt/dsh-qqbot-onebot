// 唱歌：从曲库截 15 秒原曲发成语音条。
//
// 依赖 ffmpeg / ffprobe（原 bot 也是）。没装就优雅降级，工具不注册。

import { spawn } from 'node:child_process';
import path from 'node:path';
import { readdirSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { randomInt } from 'node:crypto';

const SONG_EXTS = new Set(['.mp3', '.flac', '.m4a', '.wav', '.ogg', '.aac', '.opus']);

function run(cmd, args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch {
      resolve({ ok: false, out: '' });
      return;
    }
    let out = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ ok: false, out: '' });
    }, timeoutMs);
    child.stdout?.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, out: '' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out });
    });
  });
}

export class SongLib {
  #dir;
  #cacheDir;
  #ffmpeg;
  #ffprobe;
  #seconds;
  #songs = [];
  #ffmpegOk = null;

  constructor({ songDir, cacheDir, ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', seconds = 15 }) {
    this.#dir = songDir;
    this.#cacheDir = cacheDir;
    this.#ffmpeg = ffmpeg;
    this.#ffprobe = ffprobe;
    this.#seconds = seconds;
    this.reload();
  }

  get count() {
    return this.#songs.length;
  }

  reload() {
    this.#songs = [];
    if (!this.#dir || !existsSync(this.#dir)) return 0;
    try {
      for (const e of readdirSync(this.#dir, { withFileTypes: true })) {
        if (!e.isFile()) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (SONG_EXTS.has(ext)) this.#songs.push(path.join(this.#dir, e.name));
      }
      this.#songs.sort();
    } catch {
      // 目录读不了就当空库
    }
    return this.#songs.length;
  }

  /** ffmpeg 是否可用（缓存结果，避免每次都探） */
  async available() {
    if (this.#ffmpegOk !== null) return this.#ffmpegOk;
    const r = await run(this.#ffmpeg, ['-version'], 5000);
    this.#ffmpegOk = r.ok;
    return r.ok;
  }

  /** 曲库里的歌名列表（给工具描述用） */
  names(limit = 12) {
    return this.#songs.slice(0, limit).map((p) => path.basename(p, path.extname(p)));
  }

  /** 按名字找歌；找不到返回 null */
  pick(name) {
    if (this.#songs.length === 0) return null;
    const key = normalize(name);
    if (key) {
      const hit = this.#songs.find((p) => normalize(path.basename(p, path.extname(p))) === key)
        ?? this.#songs.find((p) => {
          const n = normalize(path.basename(p, path.extname(p)));
          return n.includes(key) || key.includes(n);
        });
      if (hit) return hit;
    }
    // 没说歌名就随机
    return this.#songs[randomInt(this.#songs.length)];
  }

  async duration(song) {
    const r = await run(this.#ffprobe, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'csv=p=0',
      song,
    ], 20000);
    const v = Number(String(r.out).trim());
    return Number.isFinite(v) ? v : 0;
  }

  /** 截一段，返回输出文件路径或 null */
  async cut(song, part = '随机') {
    const duration = await this.duration(song);
    if (duration <= 6) return null;

    const length = Math.min(this.#seconds, duration - 2);
    const p = String(part || '随机');
    let start;
    if (p.includes('开头') || p.includes('前奏')) {
      start = 0;
    } else if (p.includes('副歌') || p.includes('高潮')) {
      start = duration * (0.38 + Math.random() * 0.18);
    } else {
      start = duration * (0.08 + Math.random() * 0.57);
    }
    start = Math.max(0, Math.min(start, Math.max(0, duration - length - 0.5)));

    mkdirSync(this.#cacheDir, { recursive: true });
    const stem = normalize(path.basename(song, path.extname(song))).slice(0, 18) || 'song';
    const out = path.join(
      this.#cacheDir,
      `${stem}_${Math.floor(start)}_${randomInt(100, 999)}.mp3`,
    );

    const r = await run(this.#ffmpeg, [
      '-y', '-v', 'error',
      '-ss', start.toFixed(1),
      '-t', length.toFixed(1),
      '-i', song,
      '-ar', '24000', '-ac', '1', '-b:a', '64k',
      out,
    ]);
    if (!r.ok || !existsSync(out)) return null;
    try {
      if (statSync(out).size < 5000) {
        unlinkSync(out);
        return null;
      }
    } catch {
      return null;
    }
    return out;
  }

  /** 清理旧缓存 */
  cleanup(maxAgeHours = 6) {
    const cutoff = Date.now() - maxAgeHours * 3600 * 1000;
    let removed = 0;
    try {
      for (const name of readdirSync(this.#cacheDir)) {
        const full = path.join(this.#cacheDir, name);
        try {
          if (statSync(full).mtimeMs < cutoff) {
            unlinkSync(full);
            removed += 1;
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // 目录不存在
    }
    return removed;
  }
}

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s_\-.,!?()[\]【】《》'"]/g, '')
    .trim();
}
