// 图片理解：QQ 图片 → 模型能看的图。
//
// 两种做法（原 bot 用的是第二种）：
//   1. 把图片直接塞进 user message 的 content 里（需要模型支持 vision）
//   2. 单独调一次视觉模型，把结果当文本喂给主对话
//
// 这里用「下载并缓存 + 提供 describe_image 工具」的组合：
//   - 入站时把图片下载到本地媒体目录，body 里给出本地路径
//   - 主模型看到路径后，如果想知道图里是什么，就调 describe_image 工具
//   - 工具内部再调视觉模型
//
// 为什么这样做：DSH 的 agent 是有工具循环的，把「看图」做成工具比
// 无条件塞图更省 token，也更符合 agent 的行为方式。

import { mkdirSync, writeFileSync, existsSync, readFileSync, statSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const IMAGE_MAGIC = [
  [Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'],
  [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
  [Buffer.from('GIF87a'), 'image/gif'],
  [Buffer.from('GIF89a'), 'image/gif'],
];

/** 认得的图片扩展名（定量清理时按这个筛文件） */
const IMAGE_EXT_SET = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);

/** 按文件头判断图片格式 */
export function sniffImageMime(buf) {
  for (const [magic, mime] of IMAGE_MAGIC) {
    if (buf.length >= magic.length && buf.subarray(0, magic.length).equals(magic)) return mime;
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

const EXT_BY_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

/**
 * 下载 QQ 图片到本地缓存目录。
 * @param {object} opts
 * @param {string} opts.mediaDir 图片存放目录
 * @param {number} [opts.maxBytes] 单张大小上限
 * @param {number} [opts.maxFiles] 目录里最多保留几张（超过就删最老的，0=不限制）
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ok: boolean, path?: string, mime?: string, error?: string}>}
 */
export async function downloadImage(
  url,
  { mediaDir, maxBytes = 10 * 1024 * 1024, maxFiles = 0, timeoutMs = 30000 },
) {
  if (!url) return { ok: false, error: '没有图片地址' };

  // base64:// 形式（部分 OneBot 实现会这么给）
  if (url.startsWith('base64://')) {
    try {
      const buf = Buffer.from(url.slice('base64://'.length), 'base64');
      return saveBuf(buf, mediaDir, maxBytes, maxFiles);
    } catch (err) {
      return { ok: false, error: `base64 解码失败: ${err?.message || err}` };
    }
  }

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    return saveBuf(buf, mediaDir, maxBytes, maxFiles);
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function saveBuf(buf, mediaDir, maxBytes, maxFiles = 0) {
  if (buf.length > maxBytes) {
    return { ok: false, error: `图片太大 ${(buf.length / 1024 / 1024).toFixed(1)}MB` };
  }
  const mime = sniffImageMime(buf);
  if (!mime) return { ok: false, error: '不支持的图片格式' };

  mkdirSync(mediaDir, { recursive: true });
  const name = `img-${Date.now()}-${randomUUID().slice(0, 8)}${EXT_BY_MIME[mime] ?? '.bin'}`;
  const file = path.join(mediaDir, name);
  writeFileSync(file, buf);

  // 定量清理：超过上限就删最老的几张，保证目录里始终不超过 maxFiles 张
  if (maxFiles > 0) {
    try {
      pruneOldImages(mediaDir, maxFiles);
    } catch {
      // 清理失败不影响这次下载
    }
  }

  return { ok: true, path: file, mime };
}

/**
 * 把目录里的图片裁到 maxFiles 张，从最老的开始删。
 *
 * 按 mtime 排序而不是文件名：文件名里的时间戳是毫秒，但复制/恢复后
 * mtime 才是真实的下载先后。mtime 相同（同一毫秒）时再按文件名兜底。
 *
 * @param {string} mediaDir 图片目录
 * @param {number} maxFiles 最多保留几张
 * @returns {number} 删掉的数量
 */
export function pruneOldImages(mediaDir, maxFiles) {
  if (!Number.isFinite(maxFiles) || maxFiles <= 0) return 0;

  let entries;
  try {
    entries = readdirSync(mediaDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  const images = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const ext = path.extname(e.name).toLowerCase();
    if (!IMAGE_EXT_SET.has(ext)) continue;
    const full = path.join(mediaDir, e.name);
    let mtime = 0;
    try {
      mtime = statSync(full).mtimeMs;
    } catch {
      continue;
    }
    images.push({ full, name: e.name, mtime });
  }

  if (images.length <= maxFiles) return 0;

  // 最老的排前面
  images.sort((a, b) => (a.mtime - b.mtime) || a.name.localeCompare(b.name));

  const excess = images.length - maxFiles;
  let removed = 0;
  for (let i = 0; i < excess; i += 1) {
    try {
      unlinkSync(images[i].full);
      removed += 1;
    } catch {
      // 单个删不掉（被占用）就跳过，下次再清
    }
  }
  return removed;
}


const ANALYZE_PROMPT =
  '你是图像分析器。仔细看这张图，按下面五项各输出一行，简洁、不客套：\n' +
  '1. 主体：画面里最主要的东西或人\n' +
  '2. 人物/角色：如果有，说明是真人、动漫角色还是梗图人物；认识的说出名字，不确定就写「像 XX」；没有就写「无」\n' +
  '3. 场景与动作：在哪里、在做什么、什么表情\n' +
  '4. 文字：画面中出现的文字，原样抄下来；没有就写「无」\n' +
  '5. 风格：照片 / 截图 / 插画 / 表情包 / 梗图 等';

// 需要联网查人物时用的提示词：要求额外吐出可搜索的关键词
const ANALYZE_PROMPT_WITH_IDENTIFY =
  ANALYZE_PROMPT +
  '\n6. 搜索词：如果画面上有具体的人物/角色/作品，给出 1~3 个最适合拿去搜索引擎查的词，' +
  '用英文逗号分隔（例如「初音未来,Miku Hatsune」或「Taylor Swift」）。' +
  '如果是普通路人、无法辨认、或只是梗图模板，就写「无」。';

/**
 * 从视觉分析结果里抠出「搜索词」那一行。
 * 返回空数组表示不需要搜索。
 */
export function extractSearchTerms(description) {
  const text = String(description || '');
  const m = text.match(/^\s*6[.、)]\s*搜索词\s*[:：]\s*(.+)$/m);
  if (!m) return [];
  const raw = m[1].trim();
  if (!raw || /^(无|none|n\/a)$/i.test(raw)) return [];
  return raw
    .split(/[,，、]/)
    .map((s) => s.trim())
    .filter((s) => s && !/^(无|none)$/i.test(s))
    .slice(0, 3);
}

/**
 * 调视觉模型描述一张图。
 *
 * @param {string} filePath 本地图片路径
 * @param {object} opts
 * @param {string} opts.baseUrl 视觉模型 API base
 * @param {string} opts.apiKey
 * @param {string} opts.model
 * @param {number} [opts.maxTokens]
 * @param {boolean} [opts.identify] 是否额外要求给出可搜索的人物/角色关键词
 * @returns {Promise<string>} 描述文本；失败返回空串
 */
export async function describeImage(
  filePath,
  { baseUrl, apiKey, model, maxTokens = 320, identify = false, logger },
) {
  if (!existsSync(filePath)) return '';

  let buf;
  try {
    buf = readFileSync(filePath);
  } catch {
    return '';
  }
  const mime = sniffImageMime(buf);
  if (!mime) return '';
  const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;

  const payload = {
    model,
    messages: [
      { role: 'system', content: identify ? ANALYZE_PROMPT_WITH_IDENTIFY : ANALYZE_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: identify ? '分析这张图，并给出搜索词' : '分析这张图' },
          { type: 'image_url', image_url: { url: dataUrl, detail: 'auto' } },
        ],
      },
    ],
    max_tokens: maxTokens,
    temperature: 0.2,
    stream: false,
  };

  try {
    const res = await fetch(`${String(baseUrl).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      logger?.warn?.(`[vision] HTTP ${res.status}: ${body.slice(0, 150)}`);
      return '';
    }
    const data = await res.json();
    return String(data?.choices?.[0]?.message?.content ?? '').trim();
  } catch (err) {
    logger?.warn?.(`[vision] 分析失败: ${err?.message || err}`);
    return '';
  }
}
