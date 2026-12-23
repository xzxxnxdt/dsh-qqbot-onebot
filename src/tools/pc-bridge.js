// PowerShell 桥：调用原 bot 的 pc.ps1 完成电脑操作。
//
// 为什么不重写一份：
//   pc.ps1 是纯 PowerShell，跨语言复用没有成本，而且它已经处理了大量
//   Windows 细节（DPI 缩放、UWP 应用枚举、音量 COM 接口、多显示器截屏…）。
//   重写一遍只会引入新 bug，且和原 bot 行为不一致。
//
// 调用约定（与原 bot 完全一致）：
//   powershell -NoProfile -ExecutionPolicy Bypass -File pc.ps1 -Action <action> [-Arg <arg>] [-Delay <n>] [-DryRun]
//   脚本最后一行输出一个 JSON 对象，取 last line 解析；data.ok 表示成败。

import { spawn } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';

const PS_TIMEOUT_MS = 25000;

// PowerShell 可执行文件的候选路径。
//
// 为什么要写死绝对路径：DSH 是 Electron 应用，它启动时的 PATH 可能不含
// System32\WindowsPowerShell\v1.0（原 bot 是 python 从 cmd 起的，PATH 完整）。
// 只写 'powershell' 会 spawn ENOENT，所有电脑操作工具全部失效。
const PS_CANDIDATES = [
  process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : null,
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  'powershell.exe',
  'powershell',
].filter(Boolean);

let cachedPs = null;

/** 找一个能用的 PowerShell 路径（结果缓存） */
function resolvePowerShell() {
  if (cachedPs) return cachedPs;
  for (const cand of PS_CANDIDATES) {
    if (cand.includes('\\') || cand.includes('/')) {
      if (existsSync(cand)) {
        cachedPs = cand;
        return cand;
      }
    } else {
      // 裸命令名交给 spawn 自己找
      cachedPs = cand;
      return cand;
    }
  }
  cachedPs = 'powershell.exe';
  return cachedPs;
}

/**
 * 调 pc.ps1。
 *
 * @param {object} opts
 * @param {string} opts.scriptPath pc.ps1 的绝对路径
 * @param {string} opts.action info/shot/media/app/power/input/cursor/run/windows
 * @param {string} [opts.arg] -Arg 参数
 * @param {number} [opts.delay] -Delay 参数（秒）
 * @param {boolean} [opts.dryRun] -DryRun
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ok: boolean, data: object}>}
 */
export function callPc({ scriptPath, action, arg = '', delay = 0, dryRun = false, timeoutMs = PS_TIMEOUT_MS }) {
  // PowerShell 的 -File 只接受绝对路径（相对路径会报
  // "-File 格式不正确…请为 -File 提供具有 .ps1 文件扩展名的路径"）。
  // DSH 进程的 cwd 是 profile 目录，不是插件目录，所以必须在这里解析成绝对路径。
  const absScript = path.resolve(scriptPath);
  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    absScript,
    '-Action',
    action,
  ];
  if (arg) args.push('-Arg', arg);
  if (delay) args.push('-Delay', String(delay));
  if (dryRun) args.push('-DryRun');

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    let child;
    try {
      child = spawn(resolvePowerShell(), args, {
        windowsHide: true,
        windowsVerbatimArguments: false,
        // 工作目录固定在脚本所在目录，脚本里若有相对路径也稳定
        cwd: path.dirname(absScript),
      });
    } catch (err) {
      resolve({ ok: false, data: { msg: `无法启动 powershell: ${err?.message || err}` } });
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // 已经退出了
      }
      resolve({ ok: false, data: { msg: `脚本超时（${Math.round(timeoutMs / 1000)} 秒）` } });
    }, timeoutMs);

    child.stdout?.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, data: { msg: `powershell 启动失败: ${err?.message || err}` } });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const out = stdout.trim();
      if (!out) {
        const err = stderr.trim();
        resolve({ ok: false, data: { msg: err.slice(0, 200) || `没有输出（退出码 ${code}）` } });
        return;
      }
      // 脚本约定输出一个 JSON 对象，但实际输出常被 PowerShell 的启动横幅
      // （"Windows PowerShell / Copyright (C) Microsoft..."）和别的杂讯污染，
      // 所以不能只取最后一行。从后往前找第一个能解析成对象的 JSON。
      const data = extractJsonObject(out);
      if (data === null) {
        resolve({ ok: false, data: { msg: out.slice(0, 200) } });
        return;
      }
      resolve({ ok: Boolean(data.ok), data });
    });
  });
}

/**
 * 从混杂输出里提取最后一个合法 JSON 对象。
 * 从后往前找：pc.ps1 的 Emit 总是最后输出结果，前面的都是噪声。
 */
function extractJsonObject(text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      // 这一行不是完整 JSON，继续往前
    }
  }

  // 兜底：整段文本里抠最后一个 {...}
  const start = text.lastIndexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const v = JSON.parse(text.slice(start, end + 1));
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      // 放弃
    }
  }
  return null;
}

