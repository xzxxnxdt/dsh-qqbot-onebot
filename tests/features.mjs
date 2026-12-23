// 新功能单测：工具存储 / 表情包挑选 / 确认码 / 群聊历史 / 时间解析。
//
// 跑法：
//   node tests/features.mjs

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { makeMemoStore, makeReminderStore, parseWhen, fmtDt } from '../src/tools/memo-remind.js';
import { StickerLib } from '../src/tools/stickers.js';
import { ConfirmStore } from '../src/tools/pc-tools.js';
import { PersistentGroupHistory } from '../src/tools/group-history.js';
import { prepareText, mossPayload } from '../src/tools/tts.js';
import { parseThought, Mind } from '../src/tools/mind.js';
import { chunkText, extractText } from '../src/transport/outbound.js';
import { imageSegment, recordSegment, VOICE_EXTS } from '../src/tools/media.js';
import { sniffImageMime, downloadImage } from '../src/tools/vision.js';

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
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b), `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
}

const tmp = mkdtempSync(path.join(tmpdir(), 'qqdsh-'));
process.on('exit', () => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

// ══════════════════ memo ══════════════════
console.log('\n[1] memo 记事本');
{
  const memo = makeMemoStore(tmp);
  eq('空本子 list', memo('list'), '本子上是空的，什么都没有。');

  const add = memo('add', { text: '明天交房租' });
  ok('add 返回记录了第 1 条', add.includes('第 1 条'), add);
  ok('add 提示剩余数量', add.includes('1 件事'), add);

  memo('add', { text: '买猫粮' });
  const list = memo('list');
  ok('list 含第 1 条', list.includes('明天交房租'), list);
  ok('list 含第 2 条', list.includes('买猫粮'));
  ok('list 说还有 2 件', list.includes('还没做的 2 件'), list);

  const done = memo('done', { id: 1 });
  ok('done 划掉第 1 条', done.includes('划掉了'), done);
  ok('done 提示剩 1 件', done.includes('还剩 1 件'), done);

  const afterDone = memo('list');
  // 「明天交房租」不应再出现在「还没做的」列表里，但会出现在「最近做完的」
  const openPart = afterDone.split('最近做完的')[0];
  ok('划掉的从待办消失', !openPart.includes('明天交房租'), openPart);
  ok('最近做完里能看到', afterDone.includes('最近做完的'), afterDone);

  const rm = memo('remove', { id: 2 });
  ok('remove 删掉第 2 条', rm.includes('删了'), rm);

  eq('done 非法 id', memo('done', { id: 99 }), '没有第 99 条。');
  eq('done 缺 id', memo('done', {}), '要给我第几条的编号，比如「第 3 条做完了」。');
  eq('add 空内容', memo('add', { text: '' }), '要记什么？你还没说内容。');
}

// ══════════════════ 时间解析 ══════════════════
console.log('\n[2] remind 时间解析');
{
  const now = new Date();

  const r1 = parseWhen('10分钟后');
  const diff1 = (r1.at.getTime() - now.getTime()) / 60000;
  ok('10分钟后 ≈ 10 分钟', diff1 > 9 && diff1 < 11, `${diff1.toFixed(1)} 分钟`);

  const r2 = parseWhen('半小时后');
  const diff2 = (r2.at.getTime() - now.getTime()) / 60000;
  ok('半小时后 ≈ 30 分钟', diff2 > 29 && diff2 < 31, `${diff2.toFixed(1)} 分钟`);

  const r3 = parseWhen('2小时后');
  const diff3 = (r3.at.getTime() - now.getTime()) / 60000;
  ok('2小时后 ≈ 120 分钟', diff3 > 119 && diff3 < 121, `${diff3.toFixed(1)} 分钟`);

  const r4 = parseWhen('明天 8:00');
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  ok('明天 8:00 日期对', r4.at.getDate() === tomorrow.getDate(), `${r4.at} vs ${tomorrow}`);
  ok('明天 8:00 小时对', r4.at.getHours() === 8, String(r4.at.getHours()));

  const r5 = parseWhen('20:30');
  ok('20:30 小时对', r5.at.getHours() === 20, String(r5.at.getHours()));
  ok('20:30 分钟对', r5.at.getMinutes() === 30, String(r5.at.getMinutes()));

  const r6 = parseWhen('晚上8点');
  ok('晚上8点 → 20 点', r6.at.getHours() === 20, String(r6.at.getHours()));

  const r7 = parseWhen('下午3点');
  ok('下午3点 → 15 点', r7.at.getHours() === 15, String(r7.at.getHours()));

  // 异常
  let threw = false;
  try {
    parseWhen('一会儿');
  } catch {
    threw = true;
  }
  ok('「一会儿」解析失败', threw);

  threw = false;
  try {
    parseWhen('');
  } catch {
    threw = true;
  }
  ok('空时间解析失败', threw);

  ok('fmtDt 格式', /^\d{2}-\d{2} \d{2}:\d{2} 周[一二三四五六日]$/.test(fmtDt(new Date())));
}

// ══════════════════ remind 存储 ══════════════════
console.log('\n[3] remind 存储');
{
  const dataDir = mkdtempSync(path.join(tmp, 'rem-'));
  const rem = makeReminderStore(dataDir);

  const add = rem.add({ when: '10分钟后', text: '喝水' });
  ok('add 成功', add.includes('喝水'), add);
  ok('add 返回了时间', add.includes('提醒你'), add);

  const list = rem.list();
  ok('list 有一条', list.includes('喝水'), list);

  const due = rem.due(Math.floor(Date.now() / 1000) + 3600);
  eq('due 能取到未来的提醒', due.length, 1);

  rem.markFired(due[0], Math.floor(Date.now() / 1000));
  const after = rem.all();
  eq('一次性提醒触发后被删', after.length, 0);

  const add2 = rem.add({ when: '一会儿', text: 'x' });
  ok('非法时间给提示', !add2.includes('提醒你'), add2);
}

// ══════════════════ 表情包 ══════════════════
console.log('\n[4] 表情包挑选');
{
  const dir = mkdtempSync(path.join(tmp, 'st-'));
  mkdirSync(path.join(dir, 'auto'), { recursive: true });
  // 造几张假图（内容不重要，只要后缀对）
  writeFileSync(path.join(dir, '无语_1.png'), 'x');
  writeFileSync(path.join(dir, '笑死_2.png'), 'x');
  writeFileSync(path.join(dir, '可爱_猫.png'), 'x');
  mkdirSync(path.join(dir, 'sub'), { recursive: true });
  writeFileSync(path.join(dir, 'sub', '得意_3.jpg'), 'x');
  writeFileSync(path.join(dir, 'auto', 'tags.json'), JSON.stringify({ '无语_1.png': ['无语', '翻白眼'] }));

  const lib = new StickerLib(dir);
  eq('扫到 4 张图', lib.count, 4);

  const picked1 = lib.pick('无语');
  ok('按情绪挑到无语那张', picked1 && path.basename(picked1) === '无语_1.png', String(picked1));

  const picked2 = lib.pick('笑死');
  ok('按名字挑到笑死那张', picked2 && path.basename(picked2).includes('笑死'), String(picked2));

  // 挑不到的走可爱兜底
  const picked3 = lib.pick('完全不存在');
  ok('挑不到时走兜底', picked3 !== null, String(picked3));

  // 连续挑不会立刻重复
  const seen = new Set();
  for (let i = 0; i < 4; i += 1) {
    const p = lib.pick('');
    if (p) seen.add(p);
  }
  ok('多次挑选覆盖多张', seen.size > 1, `只挑到 ${seen.size} 张`);

  const tags = lib.topTags();
  ok('topTags 能读到自动标注', tags.some(([t]) => t === '无语'), JSON.stringify(tags));

  // 空库
  const emptyDir = mkdtempSync(path.join(tmp, 'empty-'));
  const emptyLib = new StickerLib(emptyDir);
  eq('空库 count = 0', emptyLib.count, 0);
  eq('空库 pick 返回 null', emptyLib.pick('x'), null);
}

// ══════════════════ 确认码 ══════════════════
console.log('\n[5] 确认码');
{
  const store = new ConfirmStore();
  const key = 'onebot:123:c2c:456';

  ok('初始没有挂起', !store.has(key));

  const msg = store.create(key, 'power', { action: 'shutdown' }, '要关机，确定吗？');
  ok('创建返回确认码', /确认码 \d{4}/.test(msg), msg);
  ok('创建后 has 为真', store.has(key));

  const m = msg.match(/确认码 (\d{4})/);
  const code = m[1];

  eq('错误码取不出', store.take(key, '0000'), null);
  ok('错码后挂起还在', store.has(key));

  const item = store.take(key, code);
  ok('正确码取出', item !== null);
  eq('取出的工具名', item.name, 'power');
  eq('取出的参数', item.args, { action: 'shutdown' });
  ok('取出后挂起清空', !store.has(key));

  // 不同会话互不影响
  store.create('a', 'control', {}, 'x');
  store.create('b', 'admin', {}, 'y');
  ok('a 有', store.has('a'));
  ok('b 有', store.has('b'));
  store.clear('a');
  ok('a 清掉了', !store.has('a'));
  ok('b 还在', store.has('b'));
}

// ══════════════════ 群聊历史 ══════════════════
console.log('\n[6] 群聊历史持久化');
{
  const dataDir = mkdtempSync(path.join(tmp, 'gh-'));
  const h = new PersistentGroupHistory(dataDir, { max: 3, ttlHours: 6 });

  h.push('self', '888', { name: 'A', content: '第一句' });
  h.push('self', '888', { name: 'B', content: '第二句' });
  h.push('self', '888', { name: 'C', content: '第三句' });
  h.push('self', '888', { name: 'D', content: '第四句' });

  const got = h.take('self', '888');
  eq('超过上限截断', got.length, 3);
  eq('丢最早的', got[0].content, '第二句');
  eq('留最新的', got[2].content, '第四句');
  ok('带时间戳', typeof got[0].ts === 'number');

  // 不同群隔离
  h.push('self', '999', { name: 'X', content: '别的群' });
  eq('群 888 不受影响', h.take('self', '888').length, 3);
  eq('群 999 独立', h.take('self', '999').length, 1);

  h.clear('self', '888');
  eq('clear 后为空', h.take('self', '888').length, 0);
  eq('别的群还在', h.take('self', '999').length, 1);

  // 落盘 + 重新加载
  h.flush();
  const h2 = new PersistentGroupHistory(dataDir, { max: 3, ttlHours: 6 });
  eq('重启后能读回', h2.take('self', '999').length, 1);
}

// ══════════════════ TTS 文本预处理 ══════════════════
// 对齐旧版 bot.py 的 prepare_tts_text：去表情、空白变逗号当停顿、
// 收拾重复标点。「语音要跟旧版一样」的回归就靠这几条盯。
console.log('\n[7] TTS 文本预处理');
{
  eq('去掉代码块', prepareText('```js\nx=1\n```'), '');
  eq('去掉链接', prepareText('看这个 https://a.com/x 吧'), '看这个，吧');
  eq('去掉 emoji', prepareText('开心😀'), '开心');
  eq('去国旗（区域指示符）', prepareText('好🇨🇳'), '好');
  eq('波浪线变省略号', prepareText('好~'), '好…');
  eq('空白变停顿', prepareText('a   b'), 'a，b');
  eq('合并重复逗号', prepareText('好，，，吧'), '好，吧');
  eq('合并英文逗号', prepareText('好,,,吧'), '好，吧');
  eq('合并长省略号', prepareText('好………吧'), '好……吧');
  eq('去首尾逗号句号', prepareText('，。好，。'), '好');
  eq('句中句号留着', prepareText('好。吧'), '好。吧');
  eq('markdown 星号照念', prepareText('**粗体**'), '**粗体**');
  eq('空输入', prepareText(''), '');
  eq('null 输入', prepareText(null), '');
}

// ══════════════════ TTS MOSS 请求体 ══════════════════
console.log('\n[7b] TTS MOSS 请求体');
{
  eq(
    '格式是 mp3（跟旧版一致）',
    mossPayload('你好', { voiceId: 'v1' }).response_format,
    'mp3',
  );
  eq('默认模型', mossPayload('你好', { voiceId: 'v1' }).model, 'moss-tts-1.5-flash');
  eq('voice_id 透传', mossPayload('你好', { voiceId: 'v1' }).voice_id, 'v1');
  eq('文本进 input', mossPayload('你好', { voiceId: 'v1' }).input, '你好');
  eq('走 url 投递', mossPayload('你好', { voiceId: 'v1' }).delivery_method, 'url');
  eq('语言带 Chinese', mossPayload('你好', { voiceId: 'v1', language: 'Chinese' }).language, 'Chinese');
  eq('没填语言就不带字段', 'language' in mossPayload('你好', { voiceId: 'v1' }), false);
  eq('模型可覆盖', mossPayload('你好', { model: 'm' }).model, 'm');
}

// ══════════════════ 念头解析 ══════════════════
console.log('\n[8] 自主思考');
{
  eq('纯 JSON', parseThought('{"thought":"想吃米饭","urge":0.3}').thought, '想吃米饭');
  eq('带围栏', parseThought('```json\n{"thought":"x"}\n```').thought, 'x');
  eq('前后有废话', parseThought('好的，这是结果：{"thought":"y"} 完').thought, 'y');
  eq('非 JSON', parseThought('随便说点什么'), null);
  eq('空', parseThought(''), null);

  const dataDir = mkdtempSync(path.join(tmp, 'mind-'));
  const mind = new Mind({ dataDir });
  mind.add({ text: '想吃米饭', urge: 0.2 });
  mind.add({ text: '想问主人今天吃饭没', about: 's1', urge: 0.9 });

  eq('active 有 2 条', mind.active(10).length, 2);
  eq('按 session 过滤', mind.active(10, 's1').length, 2); // 无 about 的也算
  eq('别的 session 只看到公共的', mind.active(10, 'other').length, 1);

  const hot = mind.pickFor('s1');
  ok('挑出憋不住的', hot && hot.text.includes('吃饭'), String(hot?.text));
  eq('s2 没有想说的', mind.pickFor('s2'), null);

  mind.markActed(hot);
  eq('标记后不再挑出', mind.pickFor('s1'), null);

  const stats = mind.stats();
  eq('统计未说出口', stats.live, 1);

  const p = mind.thinkPrompt({ now: '2026-10-28 00:00' });
  ok('提示词包含 JSON 要求', p.includes('只输出一个 JSON'), p.slice(0, 80));
  ok('提示词包含已有念头', p.includes('想吃米饭'));

  // 持久化
  const mind2 = new Mind({ dataDir });
  eq('重启后念头还在', mind2.active(10).length, 1);
}

// ══════════════════ 媒体段 ══════════════════
console.log('\n[9] 媒体消息段');
{
  const dir = mkdtempSync(path.join(tmp, 'md-'));
  const png = path.join(dir, 'a.png');
  // 写一个最小的 PNG 头
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));

  const seg = imageSegment(png);
  eq('图片段类型', seg.type, 'image');
  ok('图片段路径用正斜杠', !seg.data.file.includes('\\'), seg.data.file);

  // 不存在的文件
  let threw = false;
  try {
    imageSegment(path.join(dir, 'nope.png'));
  } catch {
    threw = true;
  }
  ok('不存在的图报错', threw);

  // 错误格式
  threw = false;
  const txt = path.join(dir, 'a.txt');
  writeFileSync(txt, 'x');
  try {
    imageSegment(txt);
  } catch {
    threw = true;
  }
  ok('非图片格式报错', threw);

  // 语音
  const wav = path.join(dir, 'a.wav');
  writeFileSync(wav, Buffer.alloc(2000));
  const vseg = recordSegment(wav);
  eq('语音段类型', vseg.type, 'record');
  ok('wav 在允许列表', VOICE_EXTS.has('.wav'));

  // 太小的音频
  threw = false;
  const tiny = path.join(dir, 'tiny.wav');
  writeFileSync(tiny, Buffer.alloc(10));
  try {
    recordSegment(tiny);
  } catch {
    threw = true;
  }
  ok('太小的音频报错', threw);
}

// ══════════════════ 图片嗅探 ══════════════════
console.log('\n[10] 图片格式嗅探');
{
  eq('PNG', sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  eq('JPEG', sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  eq('GIF87a', sniffImageMime(Buffer.from('GIF87a')), 'image/gif');
  eq('GIF89a', sniffImageMime(Buffer.from('GIF89a')), 'image/gif');

  const webp = Buffer.alloc(16);
  webp.write('RIFF', 0);
  webp.write('WEBP', 8);
  eq('WEBP', sniffImageMime(webp), 'image/webp');

  eq('不认识', sniffImageMime(Buffer.from('hello')), null);
}

// ══════════════════ 文本切分 ══════════════════
console.log('\n[11] 文本切分与提取');
{
  eq('短文本不切', chunkText('短', 10), ['短']);
  eq('空文本', chunkText('', 10), []);
  const long = 'a'.repeat(25);
  eq('长文本切成 3 段', chunkText(long, 10).length, 3);
  eq('拼回来一致', chunkText(long, 10).join(''), long);

  const nl = '第一行\n第二行\n第三行';
  const c = chunkText(nl, 8);
  ok('优先在换行处切', c.length > 1 && c[0].length <= 8, JSON.stringify(c));

  eq('提取字符串', extractText('hi'), 'hi');
  eq('提取 block', extractText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
  eq('忽略非 text block', extractText([{ type: 'tool', name: 'x' }, { type: 'text', text: 'y' }]), 'y');
}

// ══════════════════ 汇总 ══════════════════
console.log(`\n${'='.repeat(56)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(56));
process.exit(fail === 0 ? 0 : 1);
