import { locateDsh, asarPackageBase } from './_locate-dsh.mjs';
// 工具注册验证：确认 11 个工具真的注册进了 DSH 的 tools 服务，且能被执行。
//
// 为什么要单独测：
//   普通 e2e 里假 ctx 没有 tools 服务，注册路径根本没走到。
//   工具注册失败在真机上表现为「模型说能做但什么都不发生」，很难查。
//
// 跑法（需要 Electron-as-Node 读 asar）：
//   $env:ELECTRON_RUN_AS_NODE="1"
//   "D:\deepseek\DeepSeek Harness.exe" tests\tools.mjs

const ASAR = asarPackageBase(locateDsh());

const ASAR_ENTRY = {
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
  'dsh-sandbox': 'lib/index.js',
  'dsh-tools': 'lib/index.js',
};

await (async () => {
  const { register } = await import('node:module');
  const hooks = `
const PREFIX = ${JSON.stringify(ASAR)};
const E = ${JSON.stringify(ASAR_ENTRY)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@deepseek-ai/")) {
    const name = specifier.slice("@deepseek-ai/".length).split("/")[0];
    return { url: "file:///" + PREFIX + name + "/" + (E[name] || "lib/index.js"), shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
  register('data:text/javascript,' + encodeURIComponent(hooks), import.meta.url);
})();

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

// ── 直接测工具模块（不经过 cordis） ─────────────────────────
console.log('\n[1] 工具定义完整性');
const { pcToolDefs, DANGEROUS } = await import('../src/tools/pc-tools.js');
const defs = pcToolDefs();
ok('pc 工具 7 个', defs.length === 7, `实际 ${defs.length}`);
for (const d of defs) {
  ok(`${d.name} 有 name/description/parameters`, !!d.name && !!d.description && !!d.parameters);
}

console.log('\n[2] 危险工具都有确认描述');
for (const name of ['power', 'control', 'admin']) {
  ok(`${name} 有 DANGEROUS 描述`, typeof DANGEROUS[name] === 'function');
}
ok('power 描述含「关机」', DANGEROUS.power({ action: 'shutdown' }).includes('关机'));
ok('control 描述含「点击」', DANGEROUS.control({ action: 'click' }).includes('点击'));
ok('admin 描述含命令', DANGEROUS.admin({ command: 'dir' }).includes('dir'));

// ── 注册到假的 tools 服务，统计注册数 ───────────────────────
console.log('\n[3] 注册到 tools 服务');
const registered = [];
const fakeTools = {
  register(def) {
    if (!def.name) throw new Error('缺 name');
    if (!def.description) throw new Error(`${def.name} 缺 description`);
    if (!def.parameters) throw new Error(`${def.name} 缺 parameters`);
    if (!def.output?.schema) throw new Error(`${def.name} 缺 output.schema`);
    if (typeof def.output.render !== 'function') throw new Error(`${def.name} 缺 output.render`);
    if (typeof def.execute !== 'function') throw new Error(`${def.name} 缺 execute`);
    if (registered.some((d) => d.name === def.name)) throw new Error(`重名 ${def.name}`);
    registered.push(def);
  },
};

const { registerAssistantTools } = await import('../src/tools/register.js');
const { makeMemoStore, makeReminderStore } = await import('../src/tools/memo-remind.js');
const { makePcTools, ConfirmStore } = await import('../src/tools/pc-tools.js');
const { mkdtempSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const path = await import('node:path');

const tmp = mkdtempSync(path.join(tmpdir(), 'tools-'));
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const fakeCtx = {
  logger,
  get: (name) => (name === 'tools' ? fakeTools : undefined),
};

const manager = {
  findByAgent: () => ({ replyTarget: { scope: 'c2c', targetId: '1' }, sessionKey: 'k1' }),
};

const result = registerAssistantTools({
  ctx: fakeCtx,
  tools: makePcTools({ pcScript: 'x', dataDir: tmp, logger }),
  memo: makeMemoStore(tmp),
  reminders: makeReminderStore(tmp),
  confirm: new ConfirmStore(),
  manager,
  config: { confirmDangerous: true },
  logger,
  isOwner: (uid) => uid === '1',
  sessionKeyOf: () => 'k1',
  senderIdOf: (agent) => (agent?.agent ? '1' : '1'),
  sendImage: async () => {},
});

ok('注册了 9 个助理工具', result.count === 9, `实际 ${result.count}`);
ok('注册表里有 9 条', registered.length === 9, `实际 ${registered.length}`);

const names = registered.map((d) => d.name).sort();
console.log('       工具：' + names.join(', '));

for (const expect of ['admin', 'control', 'media', 'memo', 'open_app', 'power', 'remind', 'screenshot', 'system_info']) {
  ok(`包含 ${expect}`, names.includes(expect));
}

// ── 执行几个不需要真实系统的工具 ───────────────────────────
console.log('\n[4] 工具执行（不需要真实系统的）');

// memo add → 走 execute
const memoDef = registered.find((d) => d.name === 'memo');
const memoOut = await memoDef.execute({ action: 'add', text: '测试一条' }, {});
ok('memo add 返回 text', typeof memoOut?.text === 'string', JSON.stringify(memoOut));
ok('memo add 内容对', memoOut.text.includes('测试一条'), memoOut.text);

// memo list
const listOut = await memoDef.execute({ action: 'list' }, {});
ok('memo list 含刚才那条', listOut.text.includes('测试一条'), listOut.text);

// render 能产出 content blocks
const blocks = memoDef.output.render({}, listOut);
ok('render 返回 content 数组', Array.isArray(blocks) && blocks[0]?.type === 'text');

// power → 应该返回确认码，不是真关机
const powerDef = registered.find((d) => d.name === 'power');
const powerOut = await powerDef.execute({ action: 'lock' }, { agent: {} });
ok('power 返回确认码', /确认码 \d{4}/.test(powerOut.text), powerOut.text);
ok('power 没有真执行', !powerOut.text.includes('关了'), powerOut.text);

// control pos 不需要确认
const controlDef = registered.find((d) => d.name === 'control');
const posOut = await controlDef.execute({ action: 'pos' }, { agent: {} });
ok('control pos 不走确认码', !/确认码/.test(posOut.text), posOut.text);

// control click 要走确认
const clickOut = await controlDef.execute({ action: 'click', x: 1, y: 2 }, { agent: {} });
ok('control click 要确认码', /确认码 \d{4}/.test(clickOut.text), clickOut.text);

// admin 要走确认
const adminDef = registered.find((d) => d.name === 'admin');
const adminOut = await adminDef.execute({ command: 'dir' }, { agent: {} });
ok('admin 要确认码', /确认码 \d{4}/.test(adminOut.text), adminOut.text);

// ── 输出 schema 校验 ───────────────────────────────────────
console.log('\n[5] 输出符合 schema');
for (const def of registered) {
  const out = await def.execute({ action: 'list' }, {}).catch(() => null);
  if (out === null) continue;
  const schema = def.output.schema;
  const okType = typeof out === 'object' && out !== null;
  const hasRequired = (schema.required ?? []).every((k) => k in out);
  ok(`${def.name} 输出合法`, okType && hasRequired, JSON.stringify(out).slice(0, 80));
}

// ── 汇总 ───────────────────────────────────────────────────
console.log(`\n${'='.repeat(56)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(56));
process.exit(fail === 0 ? 0 : 1);
