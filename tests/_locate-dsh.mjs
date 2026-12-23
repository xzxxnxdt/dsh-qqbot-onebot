// 自动定位 DSH 的安装位置和 asar 路径。
//
// 为什么需要这个：
//   DSH 是 Electron 应用，不同机器/不同时间可能装在任意目录。
//   测试脚本里硬编码路径，DSH 一挪位置所有测试就全废。
//
// 探测顺序：
//   1. 环境变量 DSH_INSTALL_DIR / DSH_EXE
//   2. 从正在运行的 DeepSeek Harness 进程取可执行文件路径
//   3. 从 Electron 自己的 process.resourcesPath 推
//   4. 常见安装位置兜底

import { existsSync } from 'node:fs';
import path from 'node:path';
import * as execSyncModule from 'node:child_process';

/** 返回 { exe, asarRoot }；找不到时抛错并说明查过哪些地方 */
export function locateDsh() {
  const tried = [];

  // 1. 环境变量
  const envDir = process.env.DSH_INSTALL_DIR;
  if (envDir) {
    tried.push(envDir);
    const hit = fromDir(envDir);
    if (hit) return hit;
  }
  const envExe = process.env.DSH_EXE;
  if (envExe) {
    tried.push(envExe);
    const hit = fromExe(envExe);
    if (hit) return hit;
  }

  // 2. 当前进程就是 Electron 时，直接用 resourcesPath
  if (process.resourcesPath && existsSync(path.join(process.resourcesPath, 'app.asar'))) {
    const dir = path.dirname(process.resourcesPath);
    const hit = fromDir(dir);
    if (hit) return hit;
  }

  // 3. 运行中的进程
  const fromProc = fromRunningProcess();
  if (fromProc) return fromProc;

  // 4. 常见位置
  const candidates = [
    'D:\\deepseek-harness',
    'C:\\Program Files\\DeepSeek Harness',
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness'),
  ].filter(Boolean);

  for (const c of candidates) {
    tried.push(c);
    const hit = fromDir(c);
    if (hit) return hit;
  }

  throw new Error(
    `找不到 DSH 安装目录。查过：\n  ${tried.join('\n  ')}\n` +
      '可以设环境变量 DSH_INSTALL_DIR 指定。',
  );
}

function fromDir(dir) {
  const exe = path.join(dir, 'DeepSeek Harness.exe');
  const asar = path.join(dir, 'resources', 'app.asar');
  if (existsSync(asar)) {
    return { exe: existsSync(exe) ? exe : null, asarRoot: `${dir.replace(/\\/g, '/')}/resources/app.asar` };
  }
  return null;
}

function fromExe(exe) {
  if (!existsSync(exe)) return null;
  return fromDir(path.dirname(exe));
}

function fromRunningProcess() {
  try {
    // 同步探测：用 execFileSync 起一个 powershell 查进程路径
    const { execFileSync } = execSyncModule;
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -First 1).Path",
      ],
      { encoding: 'utf8', timeout: 15000, windowsHide: true },
    ).trim();
    if (out) {
      const hit = fromExe(out);
      if (hit) return hit;
    }
  } catch {
    // PowerShell 不可用就跳过
  }
  return null;
}

/**
 * asar 里某个包的基础路径（不含 file:// 前缀）。
 * 各测试脚本自己拼 `file:///` + 这个值。
 */
export function asarPackageBase(located) {
  return `${located.asarRoot}/dsh/node_modules/@deepseek-ai/`;
}
