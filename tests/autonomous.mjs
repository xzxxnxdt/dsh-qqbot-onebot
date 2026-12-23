// 离线单元测试：自主活动的纯逻辑，不连手机、不调模型。
//
// 跑法：
//   node tests/autonomous.mjs
//
// 这层最容易出问题的是「为什么她不动」——条件一堆，错一个就永远不触发。
// 所以每个拦截条件都单独测，而且 shouldAct 要能说清是哪一条拦下的。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  Autonomous,
  ACTIONS,
  KINDS,
  pickAction,
  feasibleActions,
  actionPrompt,
} from '../src/tools/autonomous.js';
import { inQuietHours } from '../src/util/quiet.js';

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
  const d = mkdtempSync(path.join(tmpdir(), 'qqbot-auto-'));
  dirs.push(d);
  return d;
}
const silent = { info() {}, warn() {}, error() {} };

// ─────────────────────────────────────────────────────────────
console.log('\n[autonomous.js] 安静时段');
{
  eq('凌晨 3 点在 2-8 里', inQuietHours('2-8', 3), true);
  eq('早上 9 点不在 2-8 里', inQuietHours('2-8', 9), false);
  eq('边界：2 点算', inQuietHours('2-8', 2), true);
  eq('边界：8 点不算', inQuietHours('2-8', 8), false);
  eq('跨零点 22-6，23 点在里', inQuietHours('22-6', 23), true);
  eq('跨零点 22-6，3 点在里', inQuietHours('22-6', 3), true);
  eq('跨零点 22-6，12 点不在', inQuietHours('22-6', 12), false);
  eq('空配置不拦', inQuietHours('', 3), false);
  eq('null 不拦', inQuietHours(null, 3), false);
  eq('乱写不拦', inQuietHours('abc', 3), false);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[autonomous.js] 能力清单');
{
  ok('至少 5 种事可做', KINDS.length >= 5);
  ok('每种都有中文名', KINDS.every((k) => ACTIONS[k].label));
  ok('每种都有提示词', KINDS.every((k) => ACTIONS[k].prompt));
  ok('每种都有权重', KINDS.every((k) => Number(ACTIONS[k].weight) > 0));

  // 手机相关的事，没手机时不该出现
  const withPhone = feasibleActions({ android: true });
  const noPhone = feasibleActions({ android: false });
  ok('有手机时能翻手机', withPhone.includes('browse_phone'));
  ok('没手机时不能翻手机', !noPhone.includes('browse_phone'));
  ok('没手机时不能看屏幕', !noPhone.includes('look_screen'));
  ok('没手机也能查东西', noPhone.includes('search_curious'));
  ok('没手机也能发呆', noPhone.includes('idle_think'));
  ok('有手机时选项更多', withPhone.length > noPhone.length);
}

console.log('\n[autonomous.js] 抽签');
{
  // 固定 rng 看抽中什么
  eq('rng=0 抽第一个', pickAction(() => 0), KINDS[0]);
  eq('rng 接近 1 抽最后一个', pickAction(() => 0.999), KINDS[KINDS.length - 1]);
  ok('抽出来的都是已知的', KINDS.includes(pickAction(() => Math.random())));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[autonomous.js] 该不该动');
{
  const A = new Autonomous({ dataDir: newDir(), logger: silent });

  // 关着
  eq('enabled=false 不动', A.shouldAct({ enabled: false }).go, false);
  ok('说清是关着的', A.shouldAct({ enabled: false }).why.includes('关着'));

  // 安静时段
  const quietHour = 3;
  const inQuiet = inQuietHours('2-8', quietHour);
  if (inQuiet) {
    eq('安静时段不动', A.shouldAct({ enabled: true, quiet: '2-8' }).go, false);
  }

  // 概率为 0 永远不动
  eq('chance=0 不动', A.shouldAct({ enabled: true, chance: 0, quiet: '' }).go, false);
  // 概率为 1 且没冷却，应该动
  const fresh = new Autonomous({ dataDir: newDir(), logger: silent });
  eq('chance=1 且无冷却会动', fresh.shouldAct({ enabled: true, chance: 1, quiet: '', maxPerDay: 5 }).go, true);

  // 今天次数到上限
  const capped = new Autonomous({ dataDir: newDir(), logger: silent });
  for (let i = 0; i < 3; i += 1) capped.record({ kind: 'idle_think' });
  eq('到上限不动', capped.shouldAct({ enabled: true, chance: 1, quiet: '', maxPerDay: 3 }).go, false);
  ok('说清是次数到了', capped.shouldAct({ enabled: true, chance: 1, quiet: '', maxPerDay: 3 }).why.includes('3 次'));

  // 冷却没到
  const cooling = new Autonomous({ dataDir: newDir(), logger: silent });
  cooling.record({ kind: 'idle_think' });
  eq('刚动过不动', cooling.shouldAct({ enabled: true, chance: 1, quiet: '', cooldownHours: 2 }).go, false);
  ok('说清是冷却', cooling.shouldAct({ enabled: true, chance: 1, quiet: '', cooldownHours: 2 }).why.includes('小时'));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[autonomous.js] 记账');
{
  const A = new Autonomous({ dataDir: newDir(), logger: silent });
  eq('一开始今天 0 次', A.countToday(), 0);
  eq('一开始距上次很久', A.hoursSinceLast() > 100, true);

  A.record({ kind: 'browse_phone', thought: '想看看游戏打折没', ok: true, detail: '翻了下商城' });
  eq('记一次后今天 1 次', A.countToday(), 1);
  ok('刚动过所以小时数很小', A.hoursSinceLast() < 0.1);

  A.record({ kind: 'search_curious', ok: false, detail: '网断了' });
  eq('再记一次今天 2 次', A.countToday(), 2);

  const recent = A.recent(5);
  eq('最近两条都在', recent.length, 2);
  eq('第一条的标签对', recent[0].label, ACTIONS.browse_phone.label);
  eq('失败也记下来', recent[1].ok, false);
  ok('念头存下来了', recent[0].thought.includes('游戏打折'));

  // 落盘恢复
  const dir2 = newDir();
  const B = new Autonomous({ dataDir: dir2, logger: silent });
  B.record({ kind: 'recall', thought: '想起上次聊的' });
  const C = new Autonomous({ dataDir: dir2, logger: silent });
  eq('新实例读回次数', C.countToday(), 1);
  ok('新实例读回日志', C.recent(5)[0].thought.includes('上次聊的'));
}

console.log('\n[autonomous.js] 日志上限');
{
  const A = new Autonomous({ dataDir: newDir(), logger: silent });
  for (let i = 0; i < 250; i += 1) A.record({ kind: 'idle_think', detail: `第${i}次` });
  ok('日志不超过 200 条', A.recent(1000).length <= 200);
  ok('留的是最新的', A.recent(1)[0].detail === '第249次');
}

// ─────────────────────────────────────────────────────────────
console.log('\n[autonomous.js] 挑事');
{
  const A = new Autonomous({ dataDir: newDir(), logger: silent });

  const p1 = A.planAction({ android: true, rng: () => 0.5 });
  ok('有手机时能挑出事', !!p1);
  ok('挑出来的带标签', !!p1.label);
  ok('挑出来的带提示词', !!p1.prompt);

  const p2 = A.planAction({ android: false, rng: () => 0.5 });
  ok('没手机时也能挑出', !!p2);
  ok('没手机不挑手机类', !p2.kind.startsWith('browse') && !p2.kind.startsWith('look'));

  // 念头提到手机，应该优先挑手机类
  const phoneThought = A.planAction({ thought: '好想看看手机上的新游戏', android: true, rng: () => 0.5 });
  ok('念头提手机就挑手机类', phoneThought.kind === 'browse_phone' || phoneThought.kind === 'look_screen');

  // 没手机时即使念头提手机，也不能挑手机类
  const noPhone = A.planAction({ thought: '想看看手机', android: false, rng: () => 0.5 });
  ok('没手机时念头也压不住', noPhone.kind !== 'browse_phone' && noPhone.kind !== 'look_screen');
}

// ─────────────────────────────────────────────────────────────
console.log('\n[autonomous.js] 指令拼装');
{
  const p = actionPrompt({ kind: 'browse_phone', thought: '想看看有没有新游戏', android: true });
  ok('说了没人找她', p.includes('没人找你'));
  ok('带上念头', p.includes('想看看有没有新游戏'));
  ok('说了手机连着', p.includes('手机是连着的'));
  ok('要求像闲聊', p.includes('不要写报告'));

  const p2 = actionPrompt({ kind: 'search_curious', android: false });
  ok('没手机就说没连', p2.includes('手机没连上'));
  ok('不硬塞念头', !p2.includes('脑子里正转着'));

  const p3 = actionPrompt({ kind: '不存在的', android: true });
  ok('未知类型退回发呆', p3.includes('发呆'));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[autonomous.js] 给模型看的记录');
{
  const A = new Autonomous({ dataDir: newDir(), logger: silent });
  eq('没干过事返回空串', A.textFor(), '');
  A.record({ kind: 'browse_phone', thought: '想看看打折', ok: true });
  const t = A.textFor();
  ok('带标题', t.includes('【你最近自己干过的事】'));
  ok('带标签', t.includes(ACTIONS.browse_phone.label));
  ok('带念头', t.includes('想看看打折'));
  ok('强调是自己干的', t.includes('不是别人让你干的'));
}

// ─────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(50)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(50));
for (const d of dirs) rmSync(d, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
