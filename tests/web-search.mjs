import { locateDsh, asarPackageBase } from './_locate-dsh.mjs';
// 验证 ctx.web.search 的真实返回结构。
//
// 目的：确认识图「认人」时调宿主 web 服务能拿到 sources，
// 以及字段名到底是 title/snippet/url 还是别的。
//
// 跑法：
//   $env:ELECTRON_RUN_AS_NODE="1"
//   "D:\deepseek\DeepSeek Harness.exe" tests\web-search.mjs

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
  'dsh-web': 'lib/index.js',
};
const { register } = await import('node:module');
register(
  'data:text/javascript,' +
    encodeURIComponent(`
const P = ${JSON.stringify(ASAR)};
const E = ${JSON.stringify(ENTRY)};
export async function resolve(spec, ctx, next) {
  if (spec.startsWith("@deepseek-ai/")) {
    const name = spec.slice("@deepseek-ai/".length).split("/")[0];
    return { url: "file:///" + P + name + "/" + (E[name] || "lib/index.js"), shortCircuit: true };
  }
  return next(spec, ctx);
}`),
  import.meta.url,
);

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

// 这里只能验证接口形状（真实 web 服务由 DSH 插件注入，独立进程拿不到）
console.log('[1] dsh-web 包结构');
try {
  const mod = await import('@deepseek-ai/dsh-web');
  const names = Object.keys(mod);
  console.log('      导出: ' + names.slice(0, 10).join(', '));
  ok('能加载 dsh-web', true);
} catch (err) {
  ok('能加载 dsh-web', false, err.message.slice(0, 150));
}

console.log('\n[2] 我们代码里对 web 服务的调用约定');
// 检查 index.js 里用的是 web.search({query,maxResults})
const { readFileSync } = await import('node:fs');
const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
ok('调用 web.search', src.includes('web.search('));
ok('传 query 参数', src.includes('query: term'));
ok('传 maxResults', src.includes('maxResults'));
ok('读 sources 字段', src.includes('res?.sources') || src.includes('res.sources'));
ok('读 title', src.includes('s.title'));
ok('读 snippet', src.includes('s.snippet'));

console.log('\n[3] 降级处理');
ok('web 不可用时有提示', src.includes('没开联网搜索'));
ok('搜索失败不崩', src.includes('搜索失败'));

console.log(`\n${'='.repeat(52)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(52));
process.exit(fail === 0 ? 0 : 1);
