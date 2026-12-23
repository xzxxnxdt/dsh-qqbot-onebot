// 会话隔离测试：确认一个人的聊天内容不会跑到另一个人的对话里。
//
// 跑法：
//   node tests/isolation.mjs
//
// 背景（真实事故）：念头生成时把全部会话的 lastMessage 拼成一段
// 【最近联络过你的人】喂给模型，再由它输出 about=某个 session。
// 模型一旦把 A 说的话记到 B 的 session 上，那条念头就会在 B 的对话里
// 被说出来——等于把 A 的私聊内容转发给了 B。
//
// 这里测的是「信息边界跟会话边界对齐」这件事，所以重点不是函数返回值，
// 而是「喂给模型的提示词里有没有别人的内容」。

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createHash } from 'node:crypto';

import { Mind, parseThought } from '../src/tools/mind.js';
import { Proactive } from '../src/tools/proactive.js';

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
  const d = mkdtempSync(path.join(tmpdir(), 'qqbot-iso-'));
  dirs.push(d);
  return d;
}
const silent = { info() {}, warn() {}, error() {} };

// 两个会话：A 和 B，各有一句私密内容
const SESSION_A = 'onebot:10000001:c2c:1111111111';
const SESSION_B = 'onebot:10000001:c2c:2222222222';
const SECRET_A = '我最近在偷偷准备辞职';
const SECRET_B = '我买了条新裙子';

// ─────────────────────────────────────────────────────────────
console.log('\n[isolation] mind.active 按会话隔离');
{
  const mind = new Mind({ dataDir: newDir(), logger: silent, enabled: true });
  mind.add({ text: '关于A的念头', about: SESSION_A, urge: 0.9 });
  mind.add({ text: '关于B的念头', about: SESSION_B, urge: 0.9 });
  mind.add({ text: '纯自己想的事', about: '', urge: 0.9 });

  const onlyA = mind.active(10, SESSION_A).map((t) => t.text);
  ok('A 能看到自己的', onlyA.includes('关于A的念头'));
  ok('A 看不到 B 的', !onlyA.includes('关于B的念头'));
  ok('A 能看到没指定对象的', onlyA.includes('纯自己想的事'));

  const onlyB = mind.active(10, SESSION_B).map((t) => t.text);
  ok('B 能看到自己的', onlyB.includes('关于B的念头'));
  ok('B 看不到 A 的', !onlyB.includes('关于A的念头'));
}

console.log('\n[isolation] mind.pickFor 不会跨会话挑');
{
  const mind = new Mind({ dataDir: newDir(), logger: silent, enabled: true });
  // 只给 A 一条高冲动的念头
  mind.add({ text: '想跟A说的事', about: SESSION_A, urge: 1 });

  eq('对 A 能挑到', mind.pickFor(SESSION_A)?.text, '想跟A说的事');
  eq('对 B 挑不到', mind.pickFor(SESSION_B), null);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[isolation] 提示词里只出现一个人');
{
  const mind = new Mind({ dataDir: newDir(), logger: silent, enabled: true });

  // 模拟 thinkOnce 现在的行为：只挑一个会话，只传它自己的内容
  const target = { sessionKey: SESSION_A, scope: 'c2c', peerId: '1111111111', lastMessage: SECRET_A };
  const people = [{
    session: target.sessionKey,
    who: `${target.scope === 'group' ? '群' : 'TA'}:${target.peerId}`,
    recent: target.lastMessage,
    ago: '一会儿',
  }];

  const prompt = mind.thinkPrompt({ people, existing: '（没什么）', now: '2026-11-15 13:00', mood: '还行', energy: '还行' });

  ok('提示词里有 A 的内容', prompt.includes(SECRET_A));
  ok('提示词里没有 B 的内容', !prompt.includes(SECRET_B));
  ok('提示词里只有 A 的 session', prompt.includes(SESSION_A) && !prompt.includes(SESSION_B));
  ok('只列了一个人', (prompt.match(/^- TA[:：]/gm) ?? []).length === 1);
}

console.log('\n[isolation] 多个人的内容绝不能同框');
{
  const mind = new Mind({ dataDir: newDir(), logger: silent, enabled: true });
  // 即使调用方错误地传了两个人，也要能看出「这是不该发生的」
  const people = [
    { session: SESSION_A, who: 'TA:1111111111', recent: SECRET_A, ago: '一会儿' },
    { session: SESSION_B, who: 'TA:2222222222', recent: SECRET_B, ago: '一会儿' },
  ];
  const prompt = mind.thinkPrompt({ people, existing: '', now: '', mood: '', energy: '' });
  // 这条测试是「反例」：证明 thinkPrompt 本身不做隔离，
  // 隔离责任在调用方（thinkOnce）。它同时提示：别在别处也用多人 people。
  ok('thinkPrompt 会把给它的都渲染出来（调用方负责只给一个）', prompt.includes(SECRET_A) && prompt.includes(SECRET_B));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[isolation] about 只接受本次可见的会话');
{
  const allowed = new Set([SESSION_A]);
  // 模拟 thinkOnce 里的过滤：模型返回了 B 的 session，应当被丢弃
  const guard = (about) => (allowed.has(String(about || '')) ? String(about) : '');

  eq('返回 A 的 session → 保留', guard(SESSION_A), SESSION_A);
  eq('返回 B 的 session → 丢掉', guard(SESSION_B), '');
  eq('返回空 → 空', guard(''), '');
  eq('返回乱七八糟 → 空', guard('whatever'), '');
}

// ─────────────────────────────────────────────────────────────
console.log('\n[isolation] 念头解析不会带出别人的东西');
{
  const raw = '{"thought":"想问问她今天怎么样","about":"' + SESSION_A + '","urge":0.8,"mood":"好奇"}';
  const t = parseThought(raw);
  eq('thought 正常', t.thought, '想问问她今天怎么样');
  eq('about 正常', t.about, SESSION_A);
  eq('urge 正常', t.urge, 0.8);
  ok('不带别人的内容', !JSON.stringify(t).includes(SECRET_B));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[isolation] 落盘后仍然按会话隔离');
{
  const d = newDir();
  const m1 = new Mind({ dataDir: d, logger: silent, enabled: true });
  m1.add({ text: 'A 的私事', about: SESSION_A, urge: 0.9 });
  m1.save();

  const m2 = new Mind({ dataDir: d, logger: silent, enabled: true });
  const a = m2.active(10, SESSION_A).map((t) => t.text);
  const b = m2.active(10, SESSION_B).map((t) => t.text);
  ok('重启后 A 还能看到自己的', a.includes('A 的私事'));
  ok('重启后 B 看不到 A 的', !b.includes('A 的私事'));
}

console.log('\n[isolation] textFor 注入的是单会话内容');
{
  const mind = new Mind({ dataDir: newDir(), logger: silent, enabled: true });
  mind.add({ text: '想跟A聊的事', about: SESSION_A, urge: 0.9 });
  mind.add({ text: '想跟B聊的事', about: SESSION_B, urge: 0.9 });

  const forA = mind.textFor(SESSION_A);
  ok('给 A 的段落含 A 的念头', forA.includes('想跟A聊的事'));
  ok('给 A 的段落不含 B 的', !forA.includes('想跟B聊的事'));

  const forB = mind.textFor(SESSION_B);
  ok('给 B 的段落含 B 的念头', forB.includes('想跟B聊的事'));
  ok('给 B 的段落不含 A 的', !forB.includes('想跟A聊的事'));
}

// ─────────────────────────────────────────────────────────────
// Scratch agent keys must be a fixed set.
//
// Real incident: onColdSpeak built one agent per contact with a key of
// `cold:${qq}`, and each key derives its own sessionId. Every proactive
// opening line to a new person therefore created a brand-new DSH session,
// so the GUI conversation list grew with the friend count.
//
// This locks the shape: the key set is constant, and it does not contain any
// per-contact value.
console.log('\n[isolation] scratch agent keys are fixed');
{
  // Mirrors session-manager.deriveSessionId
  const derive = (key) => {
    const h = createHash('sha256').update(key).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
  };

  const SCRATCH_KEYS = ['cold', 'mind', 'act', 'learn'];

  eq('scratch key count is 4', SCRATCH_KEYS.length, 4);
  ok('keys are all plain words', SCRATCH_KEYS.every((k) => /^[a-z]+$/.test(k)));
  eq('no duplicate keys', new Set(SCRATCH_KEYS).size, SCRATCH_KEYS.length);

  // Each key maps to exactly one session id, and they never collide.
  const ids = SCRATCH_KEYS.map((k) => derive(`onebot:10000001:${k}:self`));
  eq('4 distinct session ids', new Set(ids).size, 4);

  // The whole point: a per-contact key would explode the session count.
  // Show that a numeric key produces a different id (i.e. would have created
  // another session), which is exactly what the fixed key avoids.
  const perContact = ['1111111111', '2222222222', '3333333333']
    .map((qq) => derive(`onebot:10000001:cold:${qq}:self`));
  eq('per-contact keys would make 3 sessions', new Set(perContact).size, 3);
  ok('per-contact ids differ from the fixed cold id', perContact.every((id) => id !== derive('onebot:10000001:cold:self')));
}

// ─────────────────────────────────────────────────────────────
// Scratch agents must resume an existing session, not blow up on it.
//
// Real incident: ensureScratchAgent always called agents.create({ sessionId }).
// Fixed session ids means the second run finds the session already on disk and
// create() throws SessionAlreadyExistsError. learn and mind hit this every tick
// (log: 'session "679e661d-…" already exists'), so chat-style extraction and
// idle thoughts never actually ran. The fix mirrors session-manager.getOrCreate:
// resume first, create only when resume fails.
//
// index.js needs the DSH runtime and cannot be imported here, so this asserts
// on the source text. Blunt, but it catches the regression that matters.
console.log('\n[isolation] scratch agent resumes before creating');
{
  // 重构后这些逻辑搬进了 runtime/scratch.js 和 runtime/background.js，
  // 源码检查要把三个文件拼起来看。
  const src = [
    readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../src/runtime/scratch.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../src/runtime/background.js', import.meta.url), 'utf8'),
  ].join('\n');

  ok('calls agents.resume', /agents\.resume\(/.test(src));
  ok('falls back to agents.create', /agents\.create\(\{/.test(src));
  ok('resume carries the fixed sessionId', /resumeSessionId:\s*sessionId/.test(src));
  ok('resume is guarded by try/catch', /try\s*\{[^}]*agents\.resume/s.test(src));

  // The per-contact key is what used to spawn a session per stranger.
  ok('no per-contact scratch key', !/cold:\$\{qq\}/.test(src));

  const keys = [...src.matchAll(/runScratchAgent\('([^']+)'/g)].map((m) => m[1]);
  ok('scratch keys are literal words', keys.length > 0 && keys.every((k) => /^[a-z]+$/.test(k)));
  eq('scratch key set', [...new Set(keys)].sort(), ['act', 'cold', 'learn', 'mind']);
}

// ─────────────────────────────────────────────────────────────
// Never target the bot itself.
//
// Real incident: proactive picked its target straight out of activeSessions()
// with no self filter, and sayToOwner fell back to targets[0] when the owner was
// missing. Both could land on the bot's own UIN, so a proactive opening line
// came back as a message from the bot to the bot.
console.log('\n[isolation] proactive never targets self');
{
  const SELF = '10000001';
  const OTHER = '9999999999';
  const spoken = [];

  const sessions = [
    // The bot's own private session - this must never be chosen.
    { key: 'self', peerId: SELF, scope: 'c2c', lastActivity: Date.now() - 60 * 60 * 1000, lastMessage: '', speak: async (s) => spoken.push({ key: 'self', s }) },
    { key: 'other', peerId: OTHER, scope: 'c2c', lastActivity: Date.now() - 60 * 60 * 1000, lastMessage: '', speak: async (s) => spoken.push({ key: 'other', s }) },
  ];

  const p = new Proactive({
    config: { enabled: true, quiet: '', maxIdleHours: 12, coldStart: false, otherChance: 1, otherMaxPerDay: 100, otherCooldownHours: 0 },
    logger: silent,
    dataDir: newDir(),
    sessions: () => sessions,
    isOwner: () => false,
    selfId: SELF,
  });

  for (let i = 0; i < 12; i += 1) {
    await p.tick();
    await new Promise((r) => setTimeout(r, 2));
  }
  eq('never spoke to itself', spoken.filter((x) => x.key === 'self').length, 0);
  ok('spoke to the other party', spoken.filter((x) => x.key === 'other').length > 0);
}

console.log('\n[isolation] cold start skips self');
{
  const SELF = '10000001';
  const coldSpoke = [];
  const p = new Proactive({
    config: { enabled: true, quiet: '', coldStart: true, otherChance: 1, otherMaxPerDay: 100, otherCooldownHours: 0 },
    logger: silent,
    dataDir: newDir(),
    sessions: () => [],
    isOwner: () => false,
    selfId: SELF,
    // Friend list that (pathologically) contains the bot itself.
    friends: async () => [{ user_id: SELF }, { user_id: '123456' }],
    onColdSpeak: async (qq, seed) => coldSpoke.push(qq),
  });
  for (let i = 0; i < 8; i += 1) {
    await p.tick();
    await new Promise((r) => setTimeout(r, 2));
  }
  eq('never cold-spoke to itself', coldSpoke.filter((q) => q === SELF).length, 0);
  ok('cold-spoke to a real friend', coldSpoke.includes('123456'));
}

// ─────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(50)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(50));
for (const d of dirs) rmSync(d, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
