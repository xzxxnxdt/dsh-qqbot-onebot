// 离线单元测试：安卓控制的纯逻辑部分，不连设备。
//
// 跑法：
//   node tests/android.mjs
//
// 真机连不上的时候靠这几条守住最容易翻车的地方：
// bounds 解析（不同 ROM 格式不一）、控件树过滤（别把装饰元素塞给模型）、
// 元素编号（必须是 1..N 连续，模型只认编号）、shell 引号（打错就传不进去）、
// 多设备挑选（同一台手机插着 USB 又连无线就是两条记录，不锁 serial 会炸）。

import {
  parseBounds,
  parseUiXml,
  describeElement,
  shellQuote,
  renderUiList,
  pickDevice,
  ANNOTATOR,
  KEYS,
  findAdb,
  findPython,
} from '../src/tools/android.js';
import { existsSync } from 'node:fs';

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

// ─────────────────────────────────────────────────────────────
console.log('\n[android.js] bounds 解析');
{
  eq('标准写法', parseBounds('[0,100][200,300]'), [0, 100, 200, 300]);
  eq('带空格', parseBounds('[ 0 , 100 ][ 200 , 300 ]'), [0, 100, 200, 300]);
  eq('负坐标', parseBounds('[-10,-20][30,40]'), [-10, -20, 30, 40]);
  eq('零宽高照样收', parseBounds('[5,5][5,5]'), [5, 5, 5, 5]);
  eq('乱写返回 null', parseBounds('hello'), null);
  eq('空返回 null', parseBounds(''), null);
  eq('null 返回 null', parseBounds(null), null);
  eq('缺一段返回 null', parseBounds('[0,100]'), null);
  eq('带非数字返回 null', parseBounds('[a,b][c,d]'), null);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[android.js] 控件树解析');
{
  const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.android.launcher" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2408]" />
  <node index="1" text="微信" resource-id="com.tencent.mm:id/icon" class="android.widget.TextView" package="com.tencent.mm" content-desc="" clickable="true" editable="false" scrollable="false" enabled="true" bounds="[100,200][300,260]" />
  <node index="2" text="微信" resource-id="com.tencent.mm:id/icon" class="android.widget.TextView" package="com.tencent.mm" content-desc="" clickable="true" editable="false" scrollable="false" enabled="true" bounds="[100,200][300,260]" />
  <node index="3" text="" resource-id="" class="android.widget.EditText" package="com.android.settings" content-desc="搜索" clickable="false" editable="true" scrollable="false" enabled="true" bounds="[20,80][500,140]" />
  <node index="4" text="" resource-id="" class="android.widget.FrameLayout" package="com.android.launcher" content-desc="" clickable="false" enabled="true" bounds="[0,300][1080,301]" />
  <node index="5" text="设置" resource-id="" class="android.widget.TextView" package="com.android.settings" content-desc="" clickable="false" editable="false" scrollable="false" enabled="true" bounds="[10,400][200,460]" />
</hierarchy>`;

  const els = parseUiXml(xml);
  // 6 个 node 里：纯容器丢掉、重复的微信丢掉、1px 分割线丢掉 → 剩 3 个
  eq('收下可交互的', els.length, 3);
  eq('编号从 1 连续', els.map((e) => e.n), [1, 2, 3]);
  eq('同位置同文字去重', els.filter((e) => e.text === '微信').length, 1);
  eq('可点的文字元素进来', els[0].text, '微信');
  ok('中心点算对', els[0].center[0] === 200 && els[0].center[1] === 230);
  eq('输入框当可交互', els[1].editable, true);
  ok('只有文字的也收（要能被念出来）', els.some((e) => e.text === '设置'));
  ok('太小的装饰元素被丢掉', !els.some((e) => e.bounds[3] - e.bounds[1] < 4));
  ok('纯空容器被丢掉', !els.some((e) => e.cls.includes('FrameLayout')));

  eq('空 XML 返回空', parseUiXml(''), []);
  eq('null 返回空', parseUiXml(null), []);
  eq('没有 node 返回空', parseUiXml('<hierarchy></hierarchy>'), []);
  ok('坏 bounds 不炸', parseUiXml('<node text="x" clickable="true" bounds="垃圾" />').length === 0);
}

console.log('\n[android.js] 元素数量封顶');
{
  let xml = '<hierarchy>';
  for (let i = 0; i < 300; i += 1) {
    xml += `<node text="t${i}" clickable="true" bounds="[0,${i * 10}][100,${i * 10 + 50}]" />`;
  }
  xml += '</hierarchy>';
  ok('元素过多会被截断', parseUiXml(xml).length <= 200);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[android.js] 元素描述');
{
  const base = {
    n: 7,
    cls: 'android.widget.TextView',
    pkg: 'p',
    rid: 'com.x:id/abc',
    text: '',
    desc: '',
    bounds: [0, 0, 10, 10],
    center: [5, 5],
    clickable: true,
    editable: false,
    scrollable: false,
    enabled: true,
  };
  ok('有文字用文字', describeElement({ ...base, n: 1, text: '微信' }).includes('「微信」'));
  ok('没文字用描述', describeElement({ ...base, n: 2, desc: '返回' }).includes('「返回」'));
  ok('都没有退到 id', describeElement({ ...base, n: 3 }).includes('abc'));
  ok('标出可点', describeElement({ ...base, n: 4, text: 'x' }).includes('[可点]'));
  ok('标出输入框', describeElement({ ...base, n: 5, editable: true, text: 'x' }).includes('[输入框]'));
  ok('标出可滚动', describeElement({ ...base, n: 6, scrollable: true, text: 'x' }).includes('[可滚动]'));
  ok('带编号', describeElement({ ...base, n: 9, text: 'x' }).startsWith('9.'));
  ok('带位置', describeElement({ ...base, n: 9, text: 'x' }).includes('位置(0,0,10,10)'));
}

console.log('\n[android.js] 列表渲染');
{
  eq('没元素有提示', renderUiList({ elements: [] }), '（这一页没有可交互元素）');
  eq('undefined 也不炸', renderUiList(null), '（这一页没有可交互元素）');
  ok('有元素就出列表', renderUiList({
    elements: [{ n: 1, cls: 'a.b.C', rid: '', text: '好', desc: '', bounds: [0, 0, 1, 1], center: [0, 0], clickable: true, editable: false, scrollable: false }],
  }).includes('1.'));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[android.js] shell 引号');
{
  eq('普通串', shellQuote('abc'), "'abc'");
  eq('空串', shellQuote(''), "''");
  eq('null 变空', shellQuote(null), "''");
  ok('单引号被转义', shellQuote("it's") !== "'it's'");
  ok('转义后仍是一整段', shellQuote("it's").startsWith("'") && shellQuote("it's").endsWith("'"));
  ok('中文照传', shellQuote('你好').includes('你好'));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[android.js] 按键表');
{
  ok('有 back', KEYS.back === 4);
  ok('有 home', KEYS.home === 3);
  ok('有回车', KEYS.enter === 66);
  ok('有删除', KEYS.delete === 67);
  ok('按键名都小写', Object.keys(KEYS).every((k) => k === k.toLowerCase()));
}

// ─────────────────────────────────────────────────────────────
console.log('\n[android.js] 多设备挑选');
{
  const two = [
    { serial: '154538249400AND', state: 'device', model: 'V2073A' },
    { serial: '192.168.31.154:5555', state: 'device', model: 'V2073A' },
  ];

  eq('没配 serial 时挑第一台 device', pickDevice(two, '')?.serial, '154538249400AND');
  eq('配了 serial 就认死它', pickDevice(two, '192.168.31.154:5555')?.serial, '192.168.31.154:5555');
  eq('serial 不存在返回 null', pickDevice(two, '没有这台'), null);

  const mixed = [
    { serial: 'aaa', state: 'unauthorized' },
    { serial: 'bbb', state: 'offline' },
    { serial: 'ccc', state: 'device' },
  ];
  eq('跳过未授权/离线的', pickDevice(mixed, '')?.serial, 'ccc');
  eq('指定的那台即使不是 device 也认', pickDevice(mixed, 'bbb')?.serial, 'bbb');

  eq('空列表返回 null', pickDevice([], ''), null);
  eq('null 列表不炸', pickDevice(null, ''), null);
  eq('没 device 状态的返回 null', pickDevice([{ serial: 'x', state: 'offline' }], ''), null);
}

// ─────────────────────────────────────────────────────────────
console.log('\n[android.js] 自动找依赖');
{
  ok('找得到 adb', typeof findAdb() === 'string' && findAdb().length > 0);
  ok('找得到 python', typeof findPython() === 'string' && findPython().length > 0);
  // 路径写错（少一层 ..）要到真机叠图那一刻才炸，很难查，这里提前钉死
  ok('叠图脚本在', existsSync(ANNOTATOR));
  ok('叠图脚本是 py 文件', ANNOTATOR.endsWith('annotate_ui.py'));
}

// ─────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(50)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(50));
process.exit(fail === 0 ? 0 : 1);
