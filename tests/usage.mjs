// 离线单元测试：token 用量统计。
//
// 跑法：
//   node tests/usage.mjs
//
// 这块最容易错的是「把空 usage 也记进去」和「跨天不清零」，
// 两个都会让数字失真，所以都单独测。

import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Usage, fmtTokens, todayKey, KEEP_DAYS } from '../src/tools/usage.js';

let pass = 0;
let fail = 0;

function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       expected: ${JSON.stringify(expected)}`);
    console.log(`       actual:   ${JSON.stringify(actual)}`);
  }
}

function ok(name, cond) {
  if (cond) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}`);
  }
}

const dirs = [];
function newDir() {
  const d = mkdtempSync(path.join(tmpdir(), 'qqbot-usage-'));
  dirs.push(d);
  return d;
}
const silent = { info() {}, warn() {}, error() {} };

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 数字格式化');
{
  eq('个位数', fmtTokens(5), '5');
  eq('三位', fmtTokens(999), '999');
  eq('千', fmtTokens(1234), '1.2k');
  eq('万', fmtTokens(82939), '82.9k');
  eq('百万', fmtTokens(1234567), '1.23M');
  eq('十亿', fmtTokens(1234567890), '1.23B');
  eq('零', fmtTokens(0), '0');
  eq('null 当零', fmtTokens(null), '0');
  eq('乱写当零', fmtTokens('abc'), '0');
}

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 日期键');
{
  const k = todayKey();
  ok('格式是 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(k));
  eq('指定日期', todayKey(new Date(2026, 0, 5)), '2026-01-05');
  eq('补零', todayKey(new Date(2026, 8, 9)), '2026-09-09');
}

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 记一笔');
{
  const U = new Usage({ dataDir: newDir(), logger: silent });
  const t0 = U.today();
  eq('初始今天 0 轮', t0.calls, 0);
  eq('初始今天 0 token', t0.total, 0);

  const r = U.record({ inputTokens: 1000, outputTokens: 50, totalTokens: 1050, cacheReadTokens: 200 });
  ok('record 返回当天汇总', !!r);
  eq('轮次 +1', U.today().calls, 1);
  eq('输入累加', U.today().input, 1000);
  eq('输出累加', U.today().output, 50);
  eq('总量累加', U.today().total, 1050);
  eq('缓存累加', U.today().cache, 200);

  U.record({ inputTokens: 500, outputTokens: 20, totalTokens: 520 });
  eq('第二次累加轮次', U.today().calls, 2);
  eq('第二次累加输入', U.today().input, 1500);
  eq('没有 cache 字段就当 0', U.today().cache, 200);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 空 usage 不记');
{
  const U = new Usage({ dataDir: newDir(), logger: silent });
  eq('null 不记', U.record(null), null);
  eq('undefined 不记', U.record(undefined), null);
  eq('空对象不记', U.record({}), null);
  eq('全零不记', U.record({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }), null);
  eq('字符串不记', U.record('abc'), null);
  eq('轮次还是 0', U.today().calls, 0);

  // 只有 total 没有分项也要记
  U.record({ totalTokens: 100 });
  eq('只有 total 也记', U.today().calls, 1);
  eq('total 记上了', U.today().total, 100);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 最近 N 天汇总');
{
  const U = new Usage({ dataDir: newDir(), logger: silent });
  U.record({ inputTokens: 100, outputTokens: 10, totalTokens: 110 });
  U.record({ inputTokens: 200, outputTokens: 20, totalTokens: 220 });
  const w = U.recent(7);
  eq('天数 1（只有今天有数据）', w.days, 1);
  eq('轮次合计', w.calls, 2);
  eq('总量合计', w.total, 330);
  eq('输入合计', w.input, 300);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 全部历史');
{
  const U = new Usage({ dataDir: newDir(), logger: silent });
  U.record({ totalTokens: 500 });
  const a = U.all();
  eq('全部轮次', a.calls, 1);
  eq('全部总量', a.total, 500);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 落盘与恢复');
{
  const d = newDir();
  const U = new Usage({ dataDir: d, logger: silent });
  U.record({ inputTokens: 800, outputTokens: 40, totalTokens: 840, cacheReadTokens: 100 });
  U.flush();

  const raw = JSON.parse(readFileSync(path.join(d, 'usage.json'), 'utf8'));
  ok('落盘有 days 字段', !!raw.days);
  const today = raw.days[todayKey()];
  ok('落盘里有今天', !!today);
  eq('落盘轮次', today.calls, 1);
  eq('落盘总量', today.total, 840);

  const U2 = new Usage({ dataDir: d, logger: silent });
  eq('新实例读回轮次', U2.today().calls, 1);
  eq('新实例读回总量', U2.today().total, 840);
}

console.log('\n[usage.js] 坏文件不崩');
{
  const d = newDir();
  writeFileSync(path.join(d, 'usage.json'), '不是 JSON', 'utf8');
  const U = new Usage({ dataDir: d, logger: silent });
  eq('坏文件退回空', U.today().calls, 0);
  ok('坏文件下还能记', !!U.record({ totalTokens: 10 }));

  writeFileSync(path.join(d, 'usage.json'), '[1,2,3]', 'utf8');
  const U2 = new Usage({ dataDir: d, logger: silent });
  eq('数组形态退回空', U2.today().calls, 0);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 超量清理');
{
  const d = newDir();
  // 手造一个超出保留天数的文件
  const many = {};
  for (let i = 0; i < KEEP_DAYS + 20; i += 1) {
    const dt = new Date(2026, 0, 1 + i);
    many[todayKey(dt)] = { calls: 1, input: 10, output: 1, total: 11, cache: 0 };
  }
  writeFileSync(path.join(d, 'usage.json'), JSON.stringify({ days: many }), 'utf8');
  const U = new Usage({ dataDir: d, logger: silent });
  U.record({ totalTokens: 1 }); // 触发 prune
  ok('天数被裁到保留上限内', Object.keys(U.byDay(1000)).length <= KEEP_DAYS);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 给模型的文本');
{
  const U = new Usage({ dataDir: newDir(), logger: silent });
  eq('没数据返回空串', U.textFor(), '');

  U.record({ inputTokens: 1000, outputTokens: 50, totalTokens: 1050, cacheReadTokens: 500 });
  const t = U.textFor();
  ok('带标题', t.includes('【你花掉多少 token】'));
  ok('说今天几轮', t.includes('1 轮对话'));
  ok('带总量', t.includes('1.1k'));
  ok('带缓存命中率', t.includes('缓存命中'));
  ok('提醒别主动汇报', t.includes('不用主动汇报'));
}

console.log('\n[usage.js] 今天零消耗也要能说');
{
  const d = newDir();
  // 造一个只有历史数据、今天没数据的文件
  const old = {};
  const past = new Date();
  past.setDate(past.getDate() - 3);
  old[todayKey(past)] = { calls: 2, input: 100, output: 10, total: 110, cache: 0 };
  writeFileSync(path.join(d, 'usage.json'), JSON.stringify({ days: old }), 'utf8');

  const U = new Usage({ dataDir: d, logger: silent });
  const t = U.textFor();
  ok('今天没说话时说零消耗', t.includes('还没说话'));
  ok('历史数据也在', t.includes('最近'));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[usage.js] 按天明细');
{
  const U = new Usage({ dataDir: newDir(), logger: silent });
  U.record({ totalTokens: 100 });
  const days = U.byDay(7);
  eq('一天一条', days.length, 1);
  ok('带日期', typeof days[0].date === 'string');
  eq('带总量', days[0].total, 100);
}

// ─────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(50)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(50));
for (const d of dirs) rmSync(d, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
