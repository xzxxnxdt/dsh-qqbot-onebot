// 识图「认人 + 联网查」逻辑测试。
//
// 跑法：node tests/identify.mjs

import { extractSearchTerms } from '../src/tools/vision.js';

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

const SAMPLE = `1. 主体：一个蓝发双马尾的动漫少女
2. 人物/角色：动漫角色，像是初音未来
3. 场景与动作：站在舞台上，正在唱歌
4. 文字：无
5. 风格：插画
6. 搜索词：初音未来,Hatsune Miku`;

console.log('\n[1] 搜索词提取');
{
  eq('能抠出两个词', extractSearchTerms(SAMPLE), ['初音未来', 'Hatsune Miku']);
}

{
  const noPerson = SAMPLE.replace('6. 搜索词：初音未来,Hatsune Miku', '6. 搜索词：无');
  eq('「无」返回空数组', extractSearchTerms(noPerson), []);
}

{
  const noLine = SAMPLE.split('\n').slice(0, 5).join('\n');
  eq('没有第6行返回空', extractSearchTerms(noLine), []);
}

{
  eq('空字符串', extractSearchTerms(''), []);
  eq('null', extractSearchTerms(null), []);
}

{
  const zh = SAMPLE.replace('6. 搜索词：初音未来,Hatsune Miku', '6. 搜索词：泰勒·斯威夫特');
  eq('中文逗号也能切', extractSearchTerms(zh), ['泰勒·斯威夫特']);
}

{
  const multi = SAMPLE.replace('6. 搜索词：初音未来,Hatsune Miku', '6. 搜索词：原神, 雷电将军, Raiden Shogun');
  eq('最多取 3 个', extractSearchTerms(multi).length, 3);
}

{
  const colon = SAMPLE.replace('6. 搜索词：', '6. 搜索词: ');
  eq('半角冒号也行', extractSearchTerms(colon), ['初音未来', 'Hatsune Miku']);
}

{
  const paren = SAMPLE.replace('6. 搜索词：', '6. 搜索词： ');
  eq('多余空格能处理', extractSearchTerms(paren), ['初音未来', 'Hatsune Miku']);
}

console.log(`\n${'='.repeat(50)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(50));
process.exit(fail === 0 ? 0 : 1);
