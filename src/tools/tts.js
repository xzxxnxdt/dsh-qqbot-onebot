// 语音合成（TTS）。
//
// 要跟旧版听感一样，所以这里照抄旧版 bot.py 的 synthesize()：
//   1) MOSS（音质最好，走 HTTP，mp3）
//   2) edge-tts（Python 库，Node 侧没有稳定的等价包 → 用不了）
//   3) Windows SAPI（兜底，出声就行）
//
// 之前本插件的 MOSS 请求用的是 response_format: 'wav'、文件也叫 .wav，
// 跟旧版的 'mp3' 不一致，音色/码率都可能有差别；文本整理（prepareText）
// 也是自己另写的一套。这两处都按旧版的原样改回来了，见下面的注释。

import { spawn } from 'node:child_process';
import path from 'node:path';
import { existsSync, statSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const MIN_BYTES = 800;
/** 旧版 prepare_tts_text 之后会截到 200 字再送合成 */
const MAX_SPEAK_CHARS = 200;

export class TtsEngine {
  #config;
  #logger;
  #cacheDir;

  constructor(config, logger) {
    this.#config = config;
    this.#logger = logger;
    this.#cacheDir = config.ttsDir;
    try {
      mkdirSync(this.#cacheDir, { recursive: true });
    } catch {
      // 目录建不了会在合成时暴露
    }
  }

  get enabled() {
    return this.#config.enabled !== false;
  }

  /** 把文本合成为音频文件，返回路径或 null */
  async synthesize(text) {
    const raw = String(text ?? '');
    if (!raw.trim()) return null;

    // 判定顺序照旧版：先看原句长度（太长就不念），再收拾文本、截到 200 字。
    // 顺序不能换——收拾完句子会变短，反过来判会把短句误杀。
    if (raw.length > (this.#config.maxChars ?? 40)) return null;
    const clean = prepareText(raw).slice(0, MAX_SPEAK_CHARS);
    if (!clean) return null;

    const provider = String(this.#config.provider || 'auto').toLowerCase();
    const tryList = provider === 'auto' ? ['moss', 'sapi'] : [provider];

    for (const p of tryList) {
      // 后缀得跟内容一致：MOSS 出 mp3，SAPI 出 wav。之前统一叫 .wav，
      // 拿 mp3 的内容挂 .wav 的名字，下游按扩展名猜格式就出问题。
      const out = path.join(
        this.#cacheDir,
        `tts-${Date.now()}-${randomUUID().slice(0, 8)}${p === 'moss' ? '.mp3' : '.wav'}`,
      );
      try {
        let ok = false;
        if (p === 'moss') ok = await this.#moss(clean, out);
        else if (p === 'sapi') ok = await this.#sapi(clean, out);
        else if (p === 'edge') {
          this.#logger?.warn?.('[tts] edge-tts 是 Python 库，Node 侧不支持，跳过');
          ok = false;
        }
        if (ok && existsSync(out) && statSync(out).size > MIN_BYTES) {
          this.#logger?.info?.(`[tts] ${p} 合成成功 ${clean.length} 字`);
          return out;
        }
      } catch (err) {
        this.#logger?.warn?.(`[tts] ${p} 失败: ${err?.message || err}`);
      }
      // 失败残留清掉
      try {
        if (existsSync(out)) unlinkSync(out);
      } catch {
        // ignore
      }
    }
    return null;
  }

  // ── MOSS ──
  async #moss(text, outPath) {
    const cfg = this.#config.moss ?? {};
    if (!cfg.apiKey || !cfg.voiceId) return false;
    const payload = mossPayload(text, cfg);

    const res = await fetch(`${(cfg.baseUrl || 'https://api.mosi.cn').replace(/\/+$/, '')}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      this.#logger?.warn?.(`[tts] MOSS HTTP ${res.status}: ${body.slice(0, 200)}`);
      return false;
    }

    const ct = res.headers.get('content-type') || '';
    if (ct.startsWith('audio/')) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < MIN_BYTES) return false;
      writeFileSync(outPath, buf);
      return true;
    }

    const data = await res.json().catch(() => null);
    const url = data?.url;
    if (!url) {
      this.#logger?.warn?.(`[tts] MOSS 返回无音频地址: ${JSON.stringify(data).slice(0, 200)}`);
      return false;
    }
    const audio = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!audio.ok) return false;
    const buf = Buffer.from(await audio.arrayBuffer());
    if (buf.length < MIN_BYTES) return false;
    writeFileSync(outPath, buf);
    return true;
  }

  // ── Windows SAPI ──
  async #sapi(text, outPath) {
    // 文字用 base64 传，避开编码和引号问题（原 bot 也是这么做的）。
    // 这里故意不设 $s.Rate——旧版就没设，兜底音色要跟它一致。
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    const script = [
      'Add-Type -AssemblyName System.Speech;',
      `$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'));`,
      '$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;',
      `$s.SetOutputToWaveFile('${outPath.replace(/'/g, "''")}');`,
      '$s.Speak($t);',
      '$s.Dispose();',
    ].join(' ');

    return new Promise((resolve) => {
      let child;
      try {
        child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
          windowsHide: true,
        });
      } catch {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve(false);
      }, 30000);

      child.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on('close', () => {
        clearTimeout(timer);
        resolve(existsSync(outPath) && statSync(outPath).size > MIN_BYTES);
      });
    });
  }

  /** 清理旧的语音缓存（默认 24 小时） */
  cleanup(maxAgeHours = 24) {
    return cleanupDir(this.#cacheDir, maxAgeHours);
  }
}

/**
 * 组 MOSS 的请求体。
 *
 * 单独导出来是为了能测：这里定死了 response_format 是 mp3，跟旧版
 * bot.py 的 _tts_moss 一致。之前写成 wav，音色/码率跟原版对不上——
 * 「语音要跟旧版一样」这类改动，回归测试就盯这一条。
 */
export function mossPayload(text, moss = {}) {
  const payload = {
    model: moss.model || 'moss-tts-1.5-flash',
    input: text,
    voice_id: moss.voiceId,
    response_format: 'mp3',
    delivery_method: 'url',
  };
  if (moss.language) payload.language = moss.language;
  return payload;
}

/** 跟旧版 EMOJI_RE 一致：绘文字 + 区域指示符（国旗）+ 变体选择符 */
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}\uFE0F]/gu;

/**
 * 把聊天文字改成适合朗读的样子。
 *
 * 照抄旧版 bot.py 的 prepare_tts_text：去表情、把空白换成逗号当停顿、
 * 收拾重复标点。本插件之前这里另写了一套（去 markdown、压空白），
 * 读出来的味道跟旧版对不上，所以改回原样。
 *
 * 比旧版多两步：先去代码块和链接。旧版没做这步，但本插件的回复偶尔
 * 带工具输出，念出来很怪。正常聊天的读音不受影响。
 */
export function prepareText(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(EMOJI_RE, '')
    .replace(/[~～]+/g, '…')
    .replace(/\s+/g, '，')
    .replace(/[，,]{2,}/g, '，')
    .replace(/…{3,}/g, '……')
    .replace(/^[，。 ]+|[，。 ]+$/g, '');
}

function cleanupDir(dir, maxAgeHours) {
  return (async () => {
    const { readdirSync, statSync: st, unlinkSync: un } = await import('node:fs');
    const cutoff = Date.now() - maxAgeHours * 3600 * 1000;
    let removed = 0;
    try {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        try {
          if (st(full).mtimeMs < cutoff) {
            un(full);
            removed += 1;
          }
        } catch {
          // 单个文件失败不影响其他
        }
      }
    } catch {
      // 目录不存在
    }
    return removed;
  })();
}
