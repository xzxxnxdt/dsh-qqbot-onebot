// 离线单元测试：自主学习 + 聊天流水，不依赖 OneBot 服务端 / dsh / 模型。
//
// 跑法：
//   node tests/learning.mjs

import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Learning, extractJson, parseLearned, MAX_ITEMS, MAX_PER_KIND, STALE_MS } from '../src/tools/learning.js';
import { ChatLog, MAX_ENTRIES } from '../src/tools/chatlog.js';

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

// 每个用例各用一个空目录，免得落盘数据串到下一个用例
const HERE = path.dirname(fileURLToPath(import.meta.url));
const dirs = [];
function newDir() {
  const d = mkdtempSync(path.join(tmpdir(), 'qqbot-learn-'));
  dirs.push(d);
  return d;
}
const silent = { info() {}, warn() {}, error() {} };

// ─────────────────────────────────────────────────────────────
console.log('\n[chatlog.js] 聊天流水');
{
  const log = new ChatLog({ dataDir: newDir(), logger: silent, max: 5 });

  ok('空流水不报错', log.recent(10).length === 0);
  eq('没有流水时 lastTs 为 0', log.lastTs(), 0);
  eq('空流水没有新内容', log.hasNewSince(0), false);

  const r = log.push({ scope: 'c2c', peerId: '10000002', who: '主人', text: '  今天吃什么  ' });
  ok('push 返回条目', !!r);
  eq('文本被裁掉首尾空白', r.text, '今天吃什么');
  eq('length 计数', log.length, 1);
  ok('hasNewSince(0) 为真', log.hasNewSince(0));
  eq('hasNewSince(未来) 为假', log.hasNewSince(Date.now() + 10000), false);

  eq('空白文本被丢弃', log.push({ scope: 'c2c', peerId: '1', who: 'x', text: '   ' }), null);
  eq('空白文本不占位', log.length, 1);

  const long = log.push({ scope: 'group', peerId: '123', who: '阿强', text: '啊'.repeat(500) });
  ok('超长文本被截断', long.text.length === 120);

  for (let i = 0; i < 10; i += 1) {
    log.push({ scope: 'c2c', peerId: '10000002', who: '主人', text: `第${i}句` });
  }
  ok('条数不超过上限', log.length <= 5);
  ok('留的是最新的', log.recent(5).some((x) => x.text === '第9句'));

  const f = log.format(log.recent(2));
  ok('format 有时间戳', /\d{2}:\d{2}/.test(f));
  ok('format 有来源', /私聊:|群:/.test(f));
  eq('format 空输入返回空串', log.format([]), '');
}

console.log('\n[chatlog.js] 默认上限');
{
  const log = new ChatLog({ dataDir: newDir(), logger: silent });
  for (let i = 0; i < MAX_ENTRIES + 50; i += 1) {
    log.push({ scope: 'c2c', peerId: '1', who: '主人', text: `第${i}句` });
  }
  eq('超出默认上限后只留上限条', log.length, MAX_ENTRIES);
  ok('留的是最新的', log.recent(1)[0].text === `第${MAX_ENTRIES + 49}句`);
}

console.log('\n[chatlog.js] 落盘与恢复');
{
  const dir2 = newDir();
  const a = new ChatLog({ dataDir: dir2, logger: silent });
  a.push({ scope: 'c2c', peerId: '1', who: '主人', text: '记住这句' });
  a.flush();
  const raw = JSON.parse(readFileSync(path.join(dir2, 'chatlog.json'), 'utf8'));
  ok('落盘是数组', Array.isArray(raw));
  eq('落盘含这条', raw[raw.length - 1].text, '记住这句');

  const b = new ChatLog({ dataDir: dir2, logger: silent });
  ok('新实例能读回', b.recent(10).some((x) => x.text === '记住这句'));

  writeFileSync(path.join(dir2, 'chatlog.json'), '不是 JSON', 'utf8');
  const c = new ChatLog({ dataDir: dir2, logger: silent });
  eq('坏文件退回空', c.length, 0);
  ok('坏文件下还能记', !!c.push({ scope: 'c2c', peerId: '1', who: 'x', text: '还能用' }));
}

console.log('\n[chatlog.js] 自己的发言标记');
{
  const log = new ChatLog({ dataDir: newDir(), logger: silent, max: 20 });
  log.push({ scope: 'c2c', peerId: '1', who: '她', text: '吃了', self: true });
  ok('自己的发言标成「她」', log.format(log.recent(1)).includes('她:'));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[learning.js] 记一条 / 去重');
{
  const L = new Learning({ dataDir: newDir(), logger: silent });
  const e = L.add({ kind: 'slang', item: '寄', meaning: '完了、没戏了', example: '这局寄了', from: '阿强' });
  ok('add 返回新条目', !!e);
  eq('kind 落对', e.kind, 'slang');
  eq('from 记下来', e.from, '阿强');
  eq('count 为 1', L.count, 1);

  eq('换个写法也算重复', L.add({ kind: 'slang', item: '「寄」', meaning: '别的解释' }), null);
  eq('重复后 count 不变', L.count, 1);
  eq('重复会刷新解释', L.list()[0].meaning, '别的解释');

  eq('未知 kind 当 slang', L.add({ kind: '乱写的', item: '蚌埠住了' }).kind, 'slang');
  eq('空 item 不记', L.add({ item: '   ' }), null);
  eq('没 item 不记', L.add({ meaning: '只有解释' }), null);

  const long = L.add({ kind: 'tone', item: '词'.repeat(99), meaning: '义'.repeat(99), example: '例'.repeat(99) });
  ok('item 长度封顶', long.item.length === 20);
  ok('meaning 长度封顶', long.meaning.length === 60);
  ok('example 长度封顶', long.example.length === 40);

  // 「说法」类不能收一整句具体的话
  eq('phrase 太长当句子丢掉', L.add({ kind: 'phrase', item: '要不我先截个图给你看看我在不在' }), null);
  eq('person 太长当句子丢掉', L.add({ kind: 'person', item: '老板总是说一些很长很长的整句话' }), null);
  ok('phrase 短说法收得下', !!L.add({ kind: 'phrase', item: '有点东西' }));
  ok('slang 不受这条限制', !!L.add({ kind: 'slang', item: '这波是秦始皇吃花椒赢麻了啊' }));
}

console.log('\n[learning.js] addMany / 删除');
{
  const L = new Learning({ dataDir: newDir(), logger: silent });
  const n = L.addMany([
    { kind: 'slang', item: 'yyds', meaning: '永远的神' },
    { kind: 'tone', item: '句尾爱加「捏」', meaning: '有点撒娇' },
    null,
    '不是对象',
    { item: '' },
    { kind: 'phrase', item: '有点东西', meaning: '挺厉害' },
  ]);
  eq('addMany 只收有效的', n, 3);
  eq('count 为 3', L.count, 3);

  const hit = L.list().find((e) => e.item === 'yyds');
  eq('按 id 删得掉', L.remove(hit.id), 1);
  eq('删后 count 为 2', L.count, 2);
  eq('删不存在的返回 0', L.remove('没有这个 id'), 0);

  eq('按文字删得掉', L.removeByText('有点东西'), 1);
  eq('按文字删不到', L.removeByText('没学过的词'), 0);
  eq('空文字不删', L.removeByText('  '), 0);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[learning.js] 过期与超量清理');
{
  const L = new Learning({ dataDir: newDir(), logger: silent });
  const old = Date.now() - STALE_MS - 1000;
  L.addMany([
    { kind: 'slang', item: '过时梗A' },
    { kind: 'slang', item: '过时梗B' },
    { kind: 'slang', item: '新鲜梗' },
    { kind: 'tone', item: '新口癖' },
  ]);
  // 手工把两条改成过时的（直接改引用，list() 是浅拷贝）
  for (const e of L.list()) {
    if (e.item.startsWith('过时')) e.ts = old;
  }
  eq('清掉两条过时的', L.prune(), 2);
  eq('剩下两条', L.count, 2);
  ok('新鲜的留着', L.list().some((e) => e.item === '新鲜梗'));
  ok('过时的没了', !L.list().some((e) => e.item.startsWith('过时')));

  const L2 = new Learning({ dataDir: newDir(), logger: silent });
  for (let i = 0; i < MAX_PER_KIND + 10; i += 1) {
    L2.add({ kind: 'slang', item: `梗${i}` });
  }
  ok(
    '单项类别不超上限',
    L2.list().filter((e) => e.kind === 'slang').length <= MAX_PER_KIND,
  );
  ok('总量不超上限', L2.count <= MAX_ITEMS);
  ok('留的是最新的', L2.list().some((e) => e.item === `梗${MAX_PER_KIND + 9}`));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[learning.js] 拼进提示词');
{
  const L = new Learning({ dataDir: newDir(), logger: silent });
  eq('什么都没学过时返回空串', L.textFor(), '');

  L.addMany([
    { kind: 'slang', item: '寄', meaning: '完了', example: '这局寄了' },
    { kind: 'tone', item: '句尾加「捏」', meaning: '撒娇' },
  ]);
  const t = L.textFor();
  ok('带标题【你学到的】', t.includes('【你学到的】'));
  ok('带分类小标题', t.includes('〔梗/流行语〕') && t.includes('〔口癖/语气〕'));
  ok('带词条', t.includes('「寄」＝完了'));
  ok('带例句', t.includes('（例：这局寄了）'));
  ok('叮嘱别硬塞', t.includes('别刻意显摆'));
  ok('叮嘱梗别用过头', t.includes('连着用两次'));
}

console.log('\n[learning.js] 扫描提示词');
{
  const L = new Learning({ dataDir: newDir(), logger: silent });
  const p = L.prompt({ chat: '21:34 群:1 阿强: 就挺离谱的', existing: '- 「寄」＝完了' });
  ok('带聊天记录', p.includes('21:34 群:1 阿强'));
  ok('带已会的', p.includes('「寄」＝完了'));
  ok('指定输出 JSON', p.includes('{"learned"'));
  ok('要求空结果', p.includes('{"learned":[]}'));
  ok('挡住操作指令', p.includes('确认码'));
  ok('只学别人的说法', p.includes('只学**别人**的'));
  ok('不学解释性的句子', p.includes('不学内容'));
  ok('item 要是短说法', p.includes('超过 15 字'));
  ok('空聊天也能出提示词', L.prompt({}).includes('（没什么）'));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[learning.js] 抠 JSON');
{
  eq('裸 JSON', extractJson('{"a":1}'), { a: 1 });
  eq('```json 围栏', extractJson('```json\n{"a":1}\n```'), { a: 1 });
  eq('``` 围栏', extractJson('```\n{"a":1}\n```'), { a: 1 });
  eq('前后有废话', extractJson('好的，结果如下：{"a":1} 就这些'), { a: 1 });
  eq('不是对象返回 null', extractJson('只是一个字符串'), null);
  eq('空输入返回 null', extractJson(''), null);
  eq('坏 JSON 返回 null', extractJson('{"a":'), null);
}

console.log('\n[learning.js] 解析扫描结果');
{
  eq(
    '正常结果',
    parseLearned('{"learned":[{"kind":"slang","item":"寄","meaning":"完了","example":"这局寄了"}]}'),
    [{ kind: 'slang', item: '寄', meaning: '完了', example: '这局寄了' }],
  );
  eq('空学习列表', parseLearned('{"learned":[]}'), []);
  eq('没有 learned 字段', parseLearned('{"别的":1}'), []);
  eq('learned 不是数组', parseLearned('{"learned":"x"}'), []);
  eq('丢掉没有 item 的', parseLearned('{"learned":[{"meaning":"只有解释"},{}]}'), []);
  eq('垃圾输入返回空', parseLearned('完全不是 JSON'), []);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[learning.js] 落盘与恢复');
{
  const dir3 = newDir();
  const a = new Learning({ dataDir: dir3, logger: silent });
  a.add({ kind: 'slang', item: '6', meaning: '厉害' });
  a.lastLearn = 12345;
  const raw = JSON.parse(readFileSync(path.join(dir3, 'learning.json'), 'utf8'));
  ok('落盘含 items', Array.isArray(raw.items) && raw.items.length === 1);
  eq('落盘含 lastLearn', raw.lastLearn, 12345);

  const b = new Learning({ dataDir: dir3, logger: silent });
  eq('新实例读回条数', b.count, 1);
  eq('新实例读回 lastLearn', b.lastLearn, 12345);
  ok('新实例拼得出提示词', b.textFor().includes('「6」'));

  writeFileSync(path.join(dir3, 'learning.json'), '不是 JSON', 'utf8');
  const c = new Learning({ dataDir: dir3, logger: silent });
  eq('坏文件退回空', c.count, 0);
  ok('坏文件下还能加', !!c.add({ item: '还能用' }));

  writeFileSync(path.join(dir3, 'learning.json'), '[1,2,3]', 'utf8');
  const d = new Learning({ dataDir: dir3, logger: silent });
  eq('数组形态退回空', d.count, 0);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[persona] 人设和工具名对得上');
{
  // 人设里让她「遇到不认识的词就 qq_learn」——工具真叫这个名才好使。
  // 改了工具名忘了改人设，她就会去调一个不存在的东西。
  const persona = readFileSync(path.join(HERE, '..', 'prompts', 'persona.txt'), 'utf8');
  const regSrc = readFileSync(path.join(HERE, '..', 'src', 'tools', 'register.js'), 'utf8');

  ok('人设提到 qq_learn', persona.includes('qq_learn'));
  ok('注册了 qq_learn', regSrc.includes("'qq_learn'"));
  ok('注册了 qq_forget', regSrc.includes("'qq_forget'"));
  ok('人设带【你学到的】说明', persona.includes('【你学到的】'));
  ok('人设有反机器腔要求', persona.includes('别说这些，一说就露馅'));
  ok('人设不让写 Markdown', persona.includes('不用 Markdown'));
}

// ─────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(50)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(50));
for (const d of dirs) rmSync(d, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
