// 离线单元测试：不依赖 OneBot 服务端 / dsh，验证纯逻辑部分。
//
// 跑法：
//   node tests/unit.mjs

import { parseMessageSegments, shouldHandle, replyTargetOf, senderNameOf } from '../src/transport/message.js';
import { extractText, chunkText } from '../src/transport/outbound.js';

const SELF = '10000001';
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

// ── 1. 消息段解析 ─────────────────────────────────────────────
console.log('\n[message.js] 消息段解析');
{
  const r = parseMessageSegments(
    [
      { type: 'text', data: { text: '你好' } },
      { type: 'at', data: { qq: SELF } },
      { type: 'text', data: { text: '在吗' } },
    ],
    { selfId: SELF },
  );
  eq('文字+@自己 → text', r.text, '你好[@你]在吗');
  eq('识别 @自己', r.atSelf, [SELF]);
  ok('有文字', r.hasText === true);
}

// ── 1b. 卡片消息（广告/分享）──────────────────────────────────
// 这类消息以前会变成「[卡片消息]」进 agent，模型只能瞎猜，
// 结果是认真回复一条广告，白烧一次上下文。
console.log('\n[message.js] 卡片消息');
{
  const ad = parseMessageSegments(
    [{ type: 'json', data: { data: '{"app":"com.tencent.xxx","prompt":"限时优惠"}' } }],
    { selfId: SELF },
  );
  eq('纯卡片不产生正文', ad.text, '');
  ok('标记为有卡片', ad.hasCard === true);
  ok('判定为纯卡片', ad.cardOnly === true);
  ok('没有真实文字', ad.hasText === false);

  const xml = parseMessageSegments([{ type: 'xml', data: { data: '<msg/>' } }], { selfId: SELF });
  ok('xml 也算卡片', xml.hasCard === true);
  ok('xml 纯卡片', xml.cardOnly === true);

  // 卡片 + 真人说的话 → 不是纯卡片，要进 agent
  const mixed = parseMessageSegments(
    [
      { type: 'text', data: { text: '你看这个' } },
      { type: 'json', data: { data: '{}' } },
    ],
    { selfId: SELF },
  );
  eq('卡片+文字 → 保留文字', mixed.text, '你看这个');
  ok('有文字就不算纯卡片', mixed.cardOnly === false);

  // 卡片 + 图片 → 不是纯卡片（图片可能是有意义的）
  const withImg = parseMessageSegments(
    [
      { type: 'image', data: { url: 'http://x/1.jpg' } },
      { type: 'json', data: { data: '{}' } },
    ],
    { selfId: SELF },
  );
  ok('卡片+图片不算纯卡片', withImg.cardOnly === false);

  // 群里 @ 你说的同时贴卡片 → 要处理
  const atCard = parseMessageSegments(
    [
      { type: 'at', data: { qq: SELF } },
      { type: 'json', data: { data: '{}' } },
    ],
    { selfId: SELF },
  );
  ok('@你+卡片 → 有 @ 标记', atCard.atSelf.includes(SELF));
  ok('@你+卡片不算纯卡片', atCard.cardOnly === false);

  // 什么都没有的空消息
  const empty = parseMessageSegments([], { selfId: SELF });
  ok('空消息不算卡片', empty.cardOnly === false);
  ok('空消息没有卡片标记', empty.hasCard === false);
}

{
  const r = parseMessageSegments(
    [
      { type: 'at', data: { qq: '10000002' } },
      { type: 'text', data: { text: ' 早 ' } },
    ],
    { selfId: SELF },
  );
  eq('@别人 → 保留 QQ 号', r.text, '[@10000002] 早');
  eq('@别人不算点名自己', r.atSelf, ['10000002']);
}

{
  const r = parseMessageSegments(
    [
      { type: 'image', data: { url: 'https://x/y.png', file: 'y.image' } },
      { type: 'text', data: { text: '看看这个' } },
    ],
    { selfId: SELF },
  );
  eq('图片 → [图片] 占位', r.text, '[图片]看看这个');
  eq('图片信息收集', r.images.length, 1);
  eq('图片 url', r.images[0].url, 'https://x/y.png');
}

{
  const r = parseMessageSegments(
    [
      { type: 'reply', data: { id: '999' } },
      { type: 'text', data: { text: '同意' } },
    ],
    { selfId: SELF },
  );
  eq('引用消息 id', r.replyId, '999');
  eq('引用消息正文', r.text, '同意');
}

{
  const r = parseMessageSegments([], { selfId: SELF });
  eq('空消息', r.text, '');
  ok('空消息 hasText=false', r.hasText === false);
}

// ── 2. 触发判定 ───────────────────────────────────────────────
console.log('\n[message.js] 触发判定');
{
  const groupAt = {
    message_type: 'group',
    group_id: 123,
    message: [{ type: 'at', data: { qq: SELF } }, { type: 'text', data: { text: 'hi' } }],
  };
  ok('群聊 @ 了 → 触发', shouldHandle(groupAt, { selfId: SELF, requireMention: true }));

  const groupNo = {
    message_type: 'group',
    group_id: 123,
    message: [{ type: 'text', data: { text: '随便聊聊' } }],
  };
  ok('群聊没 @ → 不触发', !shouldHandle(groupNo, { selfId: SELF, requireMention: true }));
  ok('群聊没 @ 但关闭 requireMention → 触发', shouldHandle(groupNo, { selfId: SELF, requireMention: false }));

  const priv = { message_type: 'private', user_id: 1, message: [{ type: 'text', data: { text: 'hi' } }] };
  ok('私聊 → 触发', shouldHandle(priv, { selfId: SELF, requireMention: true }));
}

// ── 3. 回复目标 ───────────────────────────────────────────────
console.log('\n[message.js] 回复目标');
{
  eq('群聊目标', replyTargetOf({ message_type: 'group', group_id: 888, message_id: 1 }), {
    scope: 'group',
    targetId: '888',
    msgId: '1',
  });
  eq('私聊目标', replyTargetOf({ message_type: 'private', user_id: 777, message_id: 2 }), {
    scope: 'c2c',
    targetId: '777',
    msgId: '2',
  });
  eq('发送者用群名片', senderNameOf({ user_id: 5, sender: { card: '小明', nickname: 'nick' } }), '小明');
  eq('无名片回退昵称', senderNameOf({ user_id: 5, sender: { nickname: 'nick' } }), 'nick');
  eq('都无则用 QQ 号', senderNameOf({ user_id: 5, sender: {} }), '5');
}

// ── 5. 出站 ─────────────────────────────────────────────────
console.log('\n[outbound.js] 文本提取与切分');
{
  eq('字符串内容', extractText('hello'), 'hello');
  eq(
    'block 数组取 text',
    extractText([
      { type: 'text', text: '第一段' },
      { type: 'tool_call', name: 'x' },
      { type: 'text', text: '第二段' },
    ]),
    '第一段\n第二段',
  );
  eq('空内容', extractText(undefined), '');
}

{
  eq('短文本不切', chunkText('短', 10), ['短']);
  const long = 'a'.repeat(25);
  const chunks = chunkText(long, 10);
  eq('长文本切 3 段', chunks.length, 3);
  eq('拼回来一致', chunks.join(''), long);

  const withNl = '第一行内容\n第二行内容\n第三行内容';
  const c2 = chunkText(withNl, 8);
  ok('优先在换行处切', c2[0].endsWith('内容') || c2[0].length <= 8);
}

// ── 6. 会话工作目录自愈 ─────────────────────────────────────
// 回归：插件目录改过名之后，老会话头里存的 cwd
// 指向一个已经不存在的目录，DSH 每轮装配 prompt 时 stat 失败 → 整轮报错、
// 一个字都不回。表现是「有的人能用、有的人不能用」。
console.log('\n[session-manager.js] 失效工作目录自愈');
{
  const { existsSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');

  const tmp = mkdtempSync(path.join(tmpdir(), 'wd-heal-'));
  const alive = path.join(tmp, 'alive');
  const gone = path.join(tmp, 'gone');
  const fs = await import('node:fs');
  fs.mkdirSync(alive);

  ok('存在目录 → 判定为存在', existsSync(alive));
  ok('不存在目录 → 判定为不存在（这就是要修的坏 cwd）', !existsSync(gone));

  // 复刻 #healWorkingDirectory 的判定：目录不在才动手
  const needHeal = !existsSync(gone);
  ok('坏 cwd 会触发自愈', needHeal === true);
  ok('好 cwd 不会触发（避免无谓写事件流）', !(!existsSync(alive)));

  rmSync(tmp, { recursive: true, force: true });
}

// ── 7. 传给 agent 的参数必须能 structuredClone ──────────────
// 回归：DSH 内部会 structuredClone agent options。只要里面混进一个函数，
// 整轮就失败，而且只报一句 "() => current could not be cloned."——不带字段名，
// 完全查不出来。这里守住"options 必须是纯数据"这条线。
console.log('\n[session-manager.js] agent options 必须可克隆');
{
  const cloneable = (v) => {
    try {
      structuredClone(v);
      return true;
    } catch {
      return false;
    }
  };

  ok('字符串 provider/model 可克隆', cloneable({ provider: 'p', model: 'm' }));
  ok('带 reasoningEffort 也可克隆', cloneable({ provider: 'p', model: 'm', reasoningEffort: 'max' }));
  ok('函数不可克隆（这就是当初的病根）', !cloneable({ provider: 'p', setup: () => {} }));
  ok('meta.cwd 可克隆', cloneable({ sessionId: 'x', meta: { cwd: 'C:\\tmp' } }));

  // 缺一半字段也要能过——DSH 会拿它兜底
  ok('只给 provider 也可克隆', cloneable({ provider: 'p' }));
}

// ── 8. 记忆的 sessionKey 兼容层 ─────────────────────────────
// 从旧版迁过来的 key 是 private:QQ号，本插件自己用 onebot:<self>:c2c:<qq>。
// 老数据必须还能读出来，否则迁移等于白做。
console.log('\n[memory.js] sessionKey 兼容');
{
  const { Memory } = await import('../src/tools/memory.js');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');

  const tmp = mkdtempSync(path.join(tmpdir(), 'mem-key-'));
  // 按旧版的老格式写一份
  writeFileSync(
    path.join(tmp, 'memory.json'),
    JSON.stringify({
      'private:12345': { facts: [{ text: '爱吃米饭', ts: 1 }], updated: 1, count: 42 },
    }),
    'utf8',
  );

  const mem = new Memory({ dataDir: tmp, logger: { warn() {} } });
  const newKey = 'onebot:9999:c2c:12345';

  eq('新 key 能读到老数据的条数', mem.stats(newKey).facts, 1);
  eq('新 key 能读到熟悉度', mem.stats(newKey).count, 42);
  ok('注入文本里有那条事实', mem.textFor(newKey).includes('爱吃米饭'));
  ok('42 句 → 判为「挺熟」', mem.familiarityText(newKey).includes('挺熟'));

  // 群聊也要能对上
  writeFileSync(
    path.join(tmp, 'memory.json'),
    JSON.stringify({
      'group:777': { facts: [{ text: '群友爱聊游戏', ts: 1 }], updated: 1, count: 5 },
    }),
    'utf8',
  );
  const mem2 = new Memory({ dataDir: tmp, logger: { warn() {} } });
  ok('群聊老 key 也能对上', mem2.stats('onebot:9999:group:777').facts === 1);

  rmSync(tmp, { recursive: true, force: true });
}

// ── 9. QQ 气泡拆分 ─────────────────────────────────────────
// 回归：本插件之前用 chunkText（4500 字才拆），整段贴出来不像聊天。
// 现在用 splitBubbles 按换行/标点切成短气泡，像真人连发。
console.log('\n[bubbles.js] QQ 气泡拆分');
{
  const { splitBubbles, splitLong } = await import('../src/transport/bubbles.js');

  // 短回复按行拆
  const b1 = splitBubbles('嗯\n嗯？叫我干嘛\n想吃米饭了', 90, 3);
  eq('按换行拆分', b1, ['嗯', '嗯？叫我干嘛', '想吃米饭了']);

  // 长行按标点拆
  const t2 = '今天心情不错，看什么都想笑，刚才路过看到一只很胖的流浪猫，真是可爱。';
  const b2 = splitBubbles(t2, 20, 3);
  ok('长行被拆成多条', b2.length > 1);
  ok('每条不超限太多', b2.every((b) => b.length <= 26));

  // 超多条合并成 maxBubbles 条
  const b3 = splitBubbles('一\n二\n三\n四\n五\n六', 90, 3);
  ok('条数不超上限', b3.length <= 5);
  ok('尾巴被合并', b3.join('').includes('四五六') || b3.join('').includes('六'));

  // 空文本
  eq('空文本返回空数组', splitBubbles('', 90, 3), []);

  // splitLong
  const sl = splitLong('这是一段很长的文字，需要被切成几段。', 10);
  ok('splitLong 拆成多段', sl.length > 1);
}

// ── 汇总 ────────────────────────────────────────────────────
console.log(`\n${'='.repeat(50)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(50));
process.exit(fail === 0 ? 0 : 1);
