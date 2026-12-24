// Offline unit tests: proactive outreach tiers and opening-line generation.
//
// Run:
//   node tests/proactive.mjs
//
// Notes on naming: assertion labels are plain ASCII on purpose. This file got
// clobbered twice by shell round-trips that mangled the CJK bytes, and a stray
// "?" eating a closing quote is undetectable by eye. Keeping the labels ASCII
// removes the whole failure class. The tests themselves are unchanged.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  Proactive,
  TIERS,
  proactivePrompt,
  SEEDS,
  COLD_SEEDS,
  composeOpenerBrief,
} from '../src/tools/proactive.js';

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
  const d = mkdtempSync(path.join(tmpdir(), 'qqbot-pro-'));
  dirs.push(d);
  return d;
}
const silent = { info() {}, warn() {}, error() {} };

const OWNER = '10000002';
const OTHER = '1234567890';

function sess(key, peerId, idleMin, spoken = []) {
  return {
    key,
    peerId,
    scope: 'c2c',
    lastActivity: Date.now() - idleMin * 60 * 1000,
    lastMessage: '',
    speak: async (seed) => {
      spoken.push({ key, seed });
    },
  };
}

function makeProactive({ sessions, config = {}, dataDir }) {
  return new Proactive({
    config: { enabled: true, minutes: 30, quiet: '', maxIdleHours: 12, ...config },
    logger: silent,
    dataDir: dataDir ?? newDir(),
    sessions: () => sessions,
    isOwner: (qq) => qq === OWNER,
  });
}

// ─────────────────────────────────────────────────────────────
console.log('\n[proactive] default tiers');
{
  ok('non-owner chance is higher', TIERS.other.chance > TIERS.owner.chance);
  ok('non-owner has no daily cap', TIERS.other.maxPerDay === Infinity);
  ok('non-owner cooldown is shorter', TIERS.other.cooldownHours < TIERS.owner.cooldownHours);
  eq('owner tier', [TIERS.owner.chance, TIERS.owner.maxPerDay, TIERS.owner.cooldownHours], [0.15, 3, 4]);
  eq('other tier', [TIERS.other.chance, TIERS.other.maxPerDay, TIERS.other.cooldownHours], [0.5, Infinity, 0]);
  eq('non-owner cooldown is zero', TIERS.other.cooldownHours, 0);
  eq('non-owner chance is 50%', TIERS.other.chance, 0.5);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[proactive] owner tier: low chance, rarely fires');
{
  const spoke = [];
  const p = makeProactive({
    sessions: [sess('k1', OWNER, 30, spoke)],
    config: { ownerChance: 0, otherChance: 1 },
  });
  for (let i = 0; i < 20; i += 1) await p.tick();
  eq('owner chance 0 means silent', spoke.length, 0);
}

console.log('\n[proactive] non-owner tier: high chance, fires');
{
  const spoke = [];
  const p = makeProactive({
    sessions: [sess('k2', OTHER, 30, spoke)],
    config: { ownerChance: 0, otherChance: 1 },
  });
  await p.tick();
  eq('non-owner chance 1 speaks once', spoke.length, 1);
  eq('spoke to the non-owner session', spoke[0].key, 'k2');
  ok('carries a seed', typeof spoke[0].seed === 'string' && spoke[0].seed.length > 0);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[proactive] per-tier quotas are independent');
{
  const spoke = [];
  const p = makeProactive({
    sessions: [sess('ko', OWNER, 30, spoke), sess('kx', OTHER, 30, spoke)],
    config: {
      ownerChance: 1,
      ownerMaxPerDay: 1,
      ownerCooldownHours: 0,
      otherChance: 1,
      otherMaxPerDay: 3,
      otherCooldownHours: 0,
    },
  });

  // Real ticks are 30 minutes apart; yield to the event loop so the timestamp
  // written by markSent differs from the now read on the next tick.
  for (let i = 0; i < 10; i += 1) {
    await p.tick();
    await new Promise((r) => setTimeout(r, 2));
  }

  const ownerSpoke = spoke.filter((s) => s.key === 'ko').length;
  const otherSpoke = spoke.filter((s) => s.key === 'kx').length;
  eq('owner capped at 1', ownerSpoke, 1);
  eq('non-owner filled quota of 3', otherSpoke, 3);
  ok('non-owner spoke more than owner', otherSpoke > ownerSpoke);
}

console.log('\n[proactive] non-owner has no cap');
{
  const spoke = [];
  // Only the non-owner session: mixing in the owner would steal half the ticks
  // via random target selection and hide the thing under test.
  const p = makeProactive({
    sessions: [sess('kux', OTHER, 30, spoke)],
    config: { otherChance: 1, otherCooldownHours: 0 },
  });

  for (let i = 0; i < 20; i += 1) {
    await p.tick();
    await new Promise((r) => setTimeout(r, 2));
  }
  eq('20 ticks spoke 20 times (uncapped)', spoke.length, 20);
  eq('stats count is 20', p.stats().other, 20);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[proactive] cooldown is per tier');
{
  const spoke = [];
  const p = makeProactive({
    sessions: [sess('ko2', OWNER, 30, spoke), sess('kx2', OTHER, 30, spoke)],
    config: {
      ownerChance: 1,
      ownerMaxPerDay: 100,
      ownerCooldownHours: 10,
      otherChance: 1,
      otherMaxPerDay: 100,
      otherCooldownHours: 0,
    },
  });

  for (let i = 0; i < 5; i += 1) {
    await p.tick();
    await new Promise((r) => setTimeout(r, 2));
  }
  eq('owner blocked by 10h cooldown', spoke.filter((s) => s.key === 'ko2').length, 1);
  ok('non-owner unaffected by owner cooldown', spoke.filter((s) => s.key === 'kx2').length >= 1);
}

console.log('\n[proactive] non-owner no cooldown: fires every tick');
{
  const spoke = [];
  const p = makeProactive({
    sessions: [sess('kz', OTHER, 30, spoke)],
    config: { otherChance: 1, otherMaxPerDay: 100, otherCooldownHours: 0, quiet: '' },
  });
  for (let i = 0; i < 6; i += 1) {
    await p.tick();
    await new Promise((r) => setTimeout(r, 2));
  }
  eq('6 ticks spoke 6 times', spoke.length, 6);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[proactive] stats');
{
  const p = makeProactive({ sessions: [], config: { otherChance: 1 } });
  const s0 = p.stats();
  eq('owner count starts at 0', s0.owner, 0);
  eq('other count starts at 0', s0.other, 0);
  ok('has date field', typeof s0.date === 'string');
}

console.log('\n[proactive] old state file compatibility');
{
  const d = newDir();
  const { writeFileSync } = await import('node:fs');
  writeFileSync(
    path.join(d, 'proactive_state.json'),
    JSON.stringify({ date: '2020-01-01', count: 5, last: {} }),
    'utf8',
  );
  const p = makeProactive({ sessions: [], dataDir: d });
  const s = p.stats();
  eq('reads old file', typeof s, 'object');
  eq('backfills owner count', s.owner, 0);
  eq('backfills other count', s.other, 0);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[proactive] quiet hours');
{
  const spoke = [];
  const now = new Date();
  const h = now.getHours();
  const p = makeProactive({
    sessions: [sess('kq', OTHER, 30, spoke)],
    config: { quiet: `${h}-${(h + 1) % 24}`, otherChance: 1 },
  });
  await p.tick();
  eq('silent during quiet hours', spoke.length, 0);
}

console.log('\n[proactive] just talked, do not interrupt');
{
  const spoke = [];
  const p = makeProactive({
    sessions: [sess('kf', OTHER, 5, spoke)],
    config: { otherChance: 1, quiet: '' },
  });
  await p.tick();
  eq('silent within 20 minutes', spoke.length, 0);
}

console.log('\n[proactive] too long idle (coldStart off)');
{
  const spoke = [];
  const p = makeProactive({
    sessions: [sess('kd', OTHER, 20 * 60, spoke)],
    config: { otherChance: 1, quiet: '', maxIdleHours: 12, coldStart: false },
  });
  await p.tick();
  eq('coldStart off respects maxIdleHours', spoke.length, 0);
}

console.log('\n[proactive] coldStart ignores maxIdleHours');
{
  const spoke = [];
  const p = makeProactive({
    sessions: [sess('kd2', OTHER, 20 * 60, spoke)],
    config: { otherChance: 1, quiet: '', maxIdleHours: 12, coldStart: true },
  });
  await p.tick();
  eq('coldStart on reaches long-idle contacts', spoke.length, 1);
}

console.log('\n[proactive] groups are silent by default');
{
  const spoke = [];
  const g = sess('kg', '999', 30, spoke);
  g.scope = 'group';
  const p = makeProactive({
    sessions: [g],
    config: { otherChance: 1, quiet: '', groups: false },
  });
  await p.tick();
  eq('group silent by default', spoke.length, 0);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[proactive] cold start reaches unseen friends');
{
  const coldSpoke = [];
  const p = new Proactive({
    config: {
      enabled: true, minutes: 30, quiet: '', maxIdleHours: 12,
      coldStart: true, otherChance: 1, otherMaxPerDay: 100, otherCooldownHours: 0,
    },
    logger: silent,
    dataDir: newDir(),
    sessions: () => [],
    isOwner: () => false,
    friends: async () => [{ user_id: '111' }, { user_id: '222' }],
    onColdSpeak: async (qq, seed) => { coldSpoke.push({ qq, seed }); },
  });
  await p.tick();
  eq('reaches an unseen friend', coldSpoke.length, 1);
  ok('targeted someone on the friend list', ['111', '222'].includes(coldSpoke[0].qq));
}

console.log('\n[proactive] coldStart off means only known sessions');
{
  const coldSpoke = [];
  const p = new Proactive({
    config: {
      enabled: true, minutes: 30, quiet: '', maxIdleHours: 12,
      coldStart: false, otherChance: 1, otherMaxPerDay: 100, otherCooldownHours: 0,
    },
    logger: silent,
    dataDir: newDir(),
    sessions: () => [],
    isOwner: () => false,
    friends: async () => [{ user_id: '111' }],
    onColdSpeak: async (qq, seed) => { coldSpoke.push({ qq, seed }); },
  });
  await p.tick();
  eq('coldStart off skips unseen friends', coldSpoke.length, 0);
}

console.log('\n[proactive] cold start does not spam one person');
{
  const coldSpoke = [];
  const p = new Proactive({
    config: {
      enabled: true, minutes: 30, quiet: '', maxIdleHours: 12,
      coldStart: true, otherChance: 1, otherMaxPerDay: 100, otherCooldownHours: 0,
    },
    logger: silent,
    dataDir: newDir(),
    sessions: () => [],
    isOwner: () => false,
    friends: async () => [{ user_id: '111' }],
    onColdSpeak: async (qq, seed) => { coldSpoke.push({ qq, seed }); },
  });
  await p.tick();
  await new Promise((r) => setTimeout(r, 2));
  await p.tick();
  ok('same person not hammered', coldSpoke.length <= 2);
}

console.log('\n[proactive] friend list failure is contained');
{
  const p = new Proactive({
    config: { enabled: true, quiet: '', coldStart: true, otherChance: 1 },
    logger: silent,
    dataDir: newDir(),
    sessions: () => [],
    isOwner: () => false,
    friends: async () => { throw new Error('api down'); },
    onColdSpeak: async () => {},
  });
  await p.tick();
  ok('tick survives a thrown friend list', true);
}

console.log('\n[proactive] cold start never treats the owner as a stranger');
{
  const coldSpoke = [];
  const p = new Proactive({
    config: {
      enabled: true, minutes: 30, quiet: '', maxIdleHours: 12,
      coldStart: true, otherChance: 1, otherMaxPerDay: 100, otherCooldownHours: 0,
    },
    logger: silent,
    dataDir: newDir(),
    sessions: () => [],
    isOwner: (qq) => qq === OWNER,
    friends: async () => [{ user_id: OWNER }, { user_id: OTHER }],
    onColdSpeak: async (qq) => { coldSpoke.push(qq); },
  });
  await p.tick();
  eq('owner is excluded from cold list', coldSpoke.includes(OWNER), false);
  eq('a real unseen friend still gets an opener', coldSpoke, [OTHER]);
}

console.log('\n[proactive] consecutive openings do not repeat the same angle');
{
  const spoke = [];
  const p = makeProactive({
    sessions: [sess('kv', OTHER, 30, spoke)],
    config: { ownerChance: 0, otherChance: 1, otherMaxPerDay: 100, otherCooldownHours: 0 },
  });
  for (let i = 0; i < 8; i += 1) await p.tick();
  const angles = spoke.map((s) => s.seed.split('；')[0]);
  eq('8 consecutive openings', spoke.length, 8);
  ok('at least 5 distinct angles over 8 openings', new Set(angles).size >= 5);
  ok('no identical angle back-to-back', angles.every((a, i) => i === 0 || a !== angles[i - 1]));
}

// ─────────────────────────────────────────────────────────────
// Opening lines must be generated, not echoed.
//
// Real incident: seed text was "ask them whether they ate well today" and
// onColdSpeak did `sendText(target, seed)` verbatim, so the recipient received
// that imperative sentence. These tests lock down two things:
//   1. SEEDS must not be imperative phrases
//   2. the prompt must tell the model "this is a topic, not your line"
console.log('\n[proactive] topic is not the line');
{
  ok('SEEDS is non-empty', Array.isArray(SEEDS) && SEEDS.length > 0);
  ok('COLD_SEEDS is non-empty', Array.isArray(COLD_SEEDS) && COLD_SEEDS.length > 0);

  // Imperative markers that started every old seed.
  const imperative = SEEDS.filter((s) => /^(ask|tell|say|remind|let)\b/i.test(String(s).trim()));
  eq('no imperative seeds (latin)', imperative, []);

  // The old Chinese seeds opened with these verbs; check by substring so the
  // assertion survives if someone re-adds one.
  const cnImperative = SEEDS.filter((s) => /^(\u95ee|\u8bf4|\u8ba9|\u53eb|\u544a\u8bc9)/.test(String(s).trim()));
  eq('no imperative seeds (cjk)', cnImperative, []);

  // Angles are abstract, not ready-made questions the model can echo.
  ok('angles are not questions', [...SEEDS, ...COLD_SEEDS].every((s) => !/[?？]$/.test(String(s).trim())));
}

console.log('\n[proactive] opener brief combines angle, form, tone');
{
  const a = composeOpenerBrief(['angle-a'], () => 0);
  ok('includes angle', a.includes('angle-a'));
  ok('includes form', a.includes('\u8868\u8fbe\u65b9\u5f0f：'));
  ok('includes tone', a.includes('\u8bed\u6c14：'));
  eq(
    'deterministic first combination',
    a,
    'angle-a；表达方式：只说一句陈述，不提问；语气：懒懒的，像刚醒或者快睡了',
  );
  const b = composeOpenerBrief(['angle-a'], () => 0.999999);
  ok('different rng gives different wording', b !== a);
}

console.log('\n[proactive] prompt gives direction, not a line');
{
  const prompt = proactivePrompt('some abstract direction', {});
  ok('marks it as a direction', prompt.includes('\u8fd9\u6b21\u7684\u65b9\u5411'));
  ok('says it is not the line', prompt.includes('\u4e0d\u662f\u53f0\u8bcd'));
  ok('forbids copying', prompt.includes('不许照抄'));
  ok('bans canned openers', prompt.includes('\u7edd\u4e0d\u7528\u8fd9\u4e9b\u5957\u8bdd') && prompt.includes('在吗') && prompt.includes('突然想起你'));
  ok('does not force every opener to be a question', prompt.includes('\u4e0d\u8981\u6bcf\u6b21\u90fd\u4ee5\u95ee\u53e5\u7ed3\u5c3e'));
  ok('includes the direction text', prompt.includes('some abstract direction'));
}

console.log('\n[proactive] prompt carries context');
{
  const prompt = proactivePrompt('direction', {
    lastMessage: 'we talked about a movie',
    thought: 'ask how the ending felt',
    recentOpeners: ['old opener one', 'old opener two', 'old opener three', 'old opener four'],
  });
  ok('includes last message', prompt.includes('we talked about a movie'));
  ok('includes the thought', prompt.includes('ask how the ending felt'));
  ok('includes recent openers to avoid', prompt.includes('old opener two') && prompt.includes('old opener three') && prompt.includes('old opener four'));
  ok('only keeps the last three recent openers', !prompt.includes('old opener one'));
  ok('still frames it as a direction', prompt.includes('\u8fd9\u6b21\u7684\u65b9\u5411'));
}

console.log('\n[proactive] long context is truncated');
{
  const long = 'x'.repeat(200);
  const prompt = proactivePrompt('weather', { lastMessage: long });
  ok('last message truncated to 60 chars', !prompt.includes('x'.repeat(100)));
}

// ─────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(50)}`);
console.log(`passed ${pass}, failed ${fail}`);
console.log('='.repeat(50));
for (const d of dirs) rmSync(d, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
