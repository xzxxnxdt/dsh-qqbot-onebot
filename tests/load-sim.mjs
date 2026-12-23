import { locateDsh, asarPackageBase } from './_locate-dsh.mjs';
// 用真实配置完整模拟 DSH 加载流程。
//
// 目的：确认启用插件后 DSH 能正常启动，不会因为插件报错而起不来。
// 这是「改 disabled: false 之后 DSH 会不会挂」的最后一道保险。
//
// 跑法：
//   $env:ELECTRON_RUN_AS_NODE="1"
//   "D:\deepseek\DeepSeek Harness.exe" tests\load-sim.mjs
//
// 结果同时写 stdout 和 tests/load-result.txt（后者便于排查被吞掉的输出）。

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULT = path.join(HERE, 'load-result.txt');

const out = [];
function log(s) {
  out.push(s);
  console.log(s);
  try {
    writeFileSync(RESULT, out.join('\n'), 'utf8');
  } catch {
    // 写不了也不影响 stdout
  }
}

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
    log(`  ok   ${name}`);
  } else {
    fail += 1;
    log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

try {
  // ── 装 asar 解析拦截 ──
  const ASAR = asarPackageBase(locateDsh());
  const ENTRY = {
    schemastery: 'lib/index.mjs',
    cordis: 'lib/index.js',
    cosmokit: 'lib/index.js',
    'dsh-llm': 'lib/index.js',
    'dsh-agent': 'lib/index.js',
    'dsh-session': 'lib/index.js',
    'dsh-util-values': 'lib/index.js',
    'dsh-typert-protocol': 'lib/index.js',
    'dsh-brand': 'lib/index.js',
    'dsh-scope': 'lib/index.js',
  };
  const { register } = await import('node:module');
  const hooks = `
const P = ${JSON.stringify(ASAR)};
const E = ${JSON.stringify(ENTRY)};
export async function resolve(spec, ctx, next) {
  if (spec.startsWith("@deepseek-ai/")) {
    const name = spec.slice("@deepseek-ai/".length).split("/")[0];
    return { url: "file:///" + P + name + "/" + (E[name] || "lib/index.js"), shortCircuit: true };
  }
  return next(spec, ctx);
}
`;
  register('data:text/javascript,' + encodeURIComponent(hooks), import.meta.url);
  log('[1] asar 解析拦截已安装');

  // ── 加载插件 ──
  const mod = await import('../src/index.js');
  log('[2] 插件导入成功');
  ok('name = im-onebot', mod.name === 'im-onebot');
  ok('inject 含 agents', Array.isArray(mod.inject) && mod.inject.includes('agents'));
  ok('apply 是函数', typeof mod.apply === 'function');
  ok('Config 是函数', typeof mod.Config === 'function');

  // ── 用真实 patch 里的配置 ──
  const config = {
    wsUrl: 'ws://127.0.0.1:59999', // 故意用不存在的端口，避免真连
    token: 'test-token',
    selfId: '10000001',
    requireMention: true,
    textChunkLimit: 4500,
    sessionIdleTimeout: 1800000,
    historyLimit: 10,
    confirmDangerous: true,
    debug: false,
    stickerAutoChance: 0.15,
    tts: { enabled: false, chance: 0, provider: 'auto', maxChars: 40 },
    vision: { download: false, maxImages: 0, maxMB: 10 },
    proactive: { enabled: false, minutes: 30, chance: 0.08, maxPerDay: 2 },
    access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] },
  };

  const validated = mod.Config(config);
  log('[3] 配置校验通过');
  ok('wsUrl 保留', validated.wsUrl === config.wsUrl);
  ok('selfId 保留', validated.selfId === '10000001');
  ok('tts.enabled 为 false', validated.tts?.enabled === false);
  ok('proactive.enabled 为 false', validated.proactive?.enabled === false);
  ok('access.c2cMode = open', validated.access?.c2cMode === 'open');

  // ── 造假 ctx 跑 apply ──
  const listeners = new Map();
  const toolsReg = [];
  const disposers = [];
  const warns = [];
  const errors = [];

  const ctx = {
    logger: {
      info: (m) => log(`      [info] ${m}`),
      warn: (m) => {
        warns.push(String(m));
        log(`      [warn] ${m}`);
      },
      error: (m) => {
        errors.push(String(m));
        log(`      [ERR] ${m}`);
      },
      debug: () => {},
    },
    agents: {
      get: () => undefined,
      resume: async () => {
        throw new Error('no session');
      },
      create: async () => ({
        agent: { followup() {}, whenIdle: async () => {} },
        dispose: async () => {},
      }),
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    effect(fn) {
      const d = fn();
      disposers.push(d);
      return () => d?.();
    },
    get(n) {
      return n === 'tools' ? { register: (d) => toolsReg.push(d) } : undefined;
    },
  };

  await mod.apply(ctx, validated);
  log('[4] apply 装配完成');
  ok('注册了助理工具（9 个）', toolsReg.length >= 9, `实际 ${toolsReg.length}`);
  ok('注册了 session/event', (listeners.get('session/event') ?? []).length > 0);
  ok('注册了 system-prompt/assemble', (listeners.get('system-prompt/assemble') ?? []).length > 0);
  ok('注册了生命周期 effect', disposers.length > 0);
  ok('装配过程中没有 error 日志', errors.length === 0, errors.join(' | ').slice(0, 200));

  log('      工具列表：' + toolsReg.map((t) => t.name).join(', '));

  // ── 收尾 ──
  let disposeErr = null;
  for (const d of disposers) {
    try {
      await d?.();
    } catch (e) {
      disposeErr = e?.message ?? String(e);
    }
  }
  log('[5] 清理完成');
  ok('dispose 不抛错', disposeErr === null, disposeErr);

  log('');
  log('='.repeat(56));
  log(`通过 ${pass}，失败 ${fail}`);
  log('='.repeat(56));
  log('');
  log(fail === 0 ? '结论：插件可以安全加载，启用后 DSH 能正常启动。' : '结论：有问题，不要启用。');
  process.exit(fail === 0 ? 0 : 1);
} catch (err) {
  log('FATAL: ' + (err?.message ?? String(err)));
  log((err?.stack ?? '').split('\n').slice(0, 10).join('\n'));
  log('');
  log('结论：加载失败，不要启用这个插件。');
  process.exit(1);
}
