// 发送媒体：图片 / 表情包 / 语音。
//
// OneBot v11 的发送方式有两种：
//   1. 本地文件：{ type: 'image', data: { file: 'file:///C:/path/a.png' } }
//   2. base64：  { type: 'image', data: { file: 'base64://<...>' } }
//
// OneBot 实现（SnowLuma / NapCat）对本地路径支持良好，但路径要用正斜杠或 file:// 形式。
// 语音用 record 段，由 OneBot 实现处理音频文件。

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
export const VOICE_EXTS = new Set(['.mp3', '.wav', '.ogg', '.aac', '.silk', '.amr', '.flac', '.m4a']);

/** 本地路径 → OneBot 可用的 file 值 */
function toOneBotFile(filePath) {
  const abs = path.resolve(filePath);
  // OneBot 实现在 Windows 上接受正斜杠的绝对路径
  return abs.replace(/\\/g, '/');
}

/** 构造图片消息段 */
export function imageSegment(filePath) {
  if (!existsSync(filePath)) throw new Error(`图片不存在: ${filePath}`);
  const st = statSync(filePath);
  if (!st.isFile()) throw new Error(`不是文件: ${filePath}`);
  const ext = path.extname(filePath).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) throw new Error(`不是图片格式: ${ext}`);
  return { type: 'image', data: { file: toOneBotFile(filePath) } };
}

/** 构造语音消息段 */
export function recordSegment(filePath) {
  if (!existsSync(filePath)) throw new Error(`音频不存在: ${filePath}`);
  const st = statSync(filePath);
  if (!st.isFile()) throw new Error(`不是文件: ${filePath}`);
  const ext = path.extname(filePath).toLowerCase();
  if (!VOICE_EXTS.has(ext)) throw new Error(`不是音频格式: ${ext}`);
  if (st.size < 500) throw new Error('音频文件太小，可能是空文件');
  return { type: 'record', data: { file: toOneBotFile(filePath) } };
}

/** 构造文字段 */
export function textSegment(text) {
  return { type: 'text', data: { text: String(text ?? '') } };
}

