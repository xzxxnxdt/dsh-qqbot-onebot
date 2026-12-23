// 数据持久化辅助：原子写 JSON，避免进程被杀时写坏文件。
//
// 原 bot 用的是 write_json_atomic（临时文件 + rename），这里照做。
// 路径基准是插件目录下的 data/，和原 bot 放在 bot 目录下同理。

import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';

export function loadJson(file, fallback) {
  try {
    const raw = readFileSync(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function saveJson(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const body = JSON.stringify(data, null, 2);
  writeFileSync(tmp, body, 'utf8');
  // rename 在同一分区是原子操作
  try {
    renameSync(tmp, file);
  } catch {
    // Windows 上目标被占用时 rename 会失败，退化为直接写
    writeFileSync(file, body, 'utf8');
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件清不掉无所谓
    }
  }
}
