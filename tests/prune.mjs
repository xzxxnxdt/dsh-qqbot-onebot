// 图片定量清理测试：超过上限时删最老的。
//
// 跑法：node tests/prune.mjs

import { mkdtempSync, rmSync, writeFileSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pruneOldImages, downloadImage } from '../src/tools/vision.js';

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

const tmp = mkdtempSync(path.join(tmpdir(), 'prune-'));
process.on('exit', () => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

// 最小合法 JPEG 头（清理只按扩展名和 mtime，不看内容）
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

/** 造 n 张图，mtime 依次递增 */
function makeImages(dir, n, startSec = 0) {
  for (let i = 0; i < n; i += 1) {
    const f = path.join(dir, `img-${String(i).padStart(3, '0')}.jpg`);
    writeFileSync(f, JPG);
    // 用 utimes 造出确定的先后顺序
    const t = 1700000000 + startSec + i * 10;
    utimesSync(f, t, t);
  }
}

// ── 1. 不超过上限时不动 ──
console.log('\n[1] 不超过上限');
{
  const d = mkdtempSync(path.join(tmp, 'a-'));
  makeImages(d, 20);
  const removed = pruneOldImages(d, 20);
  ok('20 张时一张都不删', removed === 0, `删了 ${removed}`);
  ok('文件数还是 20', readdirSync(d).length === 20);
}

// ── 2. 超过上限删最老的 ──
console.log('\n[2] 超过上限');
{
  const d = mkdtempSync(path.join(tmp, 'b-'));
  makeImages(d, 25);
  const removed = pruneOldImages(d, 20);
  ok('25 张删掉 5 张', removed === 5, `删了 ${removed}`);

  const left = readdirSync(d).sort();
  ok('剩 20 张', left.length === 20, `实际 ${left.length}`);
  ok('最老的 img-000 被删', !left.includes('img-000.jpg'), left.slice(0, 3).join(','));
  ok('最老的 img-004 被删', !left.includes('img-004.jpg'));
  ok('最新的 img-024 还在', left.includes('img-024.jpg'));
  ok('留下的从 img-005 开始', left[0] === 'img-005.jpg', left[0]);
}

// ── 3. 上限为 1 ──
console.log('\n[3] 上限 1');
{
  const d = mkdtempSync(path.join(tmp, 'c-'));
  makeImages(d, 5);
  const removed = pruneOldImages(d, 1);
  ok('5 张删 4 张', removed === 4, `删了 ${removed}`);
  const left = readdirSync(d);
  ok('只留 1 张', left.length === 1, `${left.length}`);
  ok('留的是最新那张', left[0] === 'img-004.jpg', left[0]);
}

// ── 4. 上限 0 / 负数 = 不清理 ──
console.log('\n[4] 关闭清理');
{
  const d = mkdtempSync(path.join(tmp, 'd-'));
  makeImages(d, 5);
  ok('maxFiles=0 不删', pruneOldImages(d, 0) === 0);
  ok('maxFiles=-1 不删', pruneOldImages(d, -1) === 0);
  ok('文件数没变', readdirSync(d).length === 5);
}

// ── 5. 只清图片，不动别的文件 ──
console.log('\n[5] 只清图片');
{
  const d = mkdtempSync(path.join(tmp, 'e-'));
  makeImages(d, 25);
  writeFileSync(path.join(d, 'notes.txt'), 'x');
  writeFileSync(path.join(d, 'tags.json'), '{}');
  pruneOldImages(d, 20);
  const left = readdirSync(d);
  ok('txt 没被删', left.includes('notes.txt'));
  ok('json 没被删', left.includes('tags.json'));
  ok('图片剩 20 张', left.filter((f) => f.endsWith('.jpg')).length === 20);
}

// ── 6. 目录不存在不炸 ──
console.log('\n[6] 边界');
{
  ok('目录不存在返回 0', pruneOldImages(path.join(tmp, 'nope'), 20) === 0);
}

// ── 7. downloadImage 带 maxFiles 会自动裁 ──
console.log('\n[7] 下载时自动清理');
{
  const d = mkdtempSync(path.join(tmp, 'f-'));
  // 先放 20 张老的
  makeImages(d, 20);
  ok('初始 20 张', readdirSync(d).length === 20);

  // 再下载 1 张（用 base64:// 免网络）
  const b64 = `base64://${JPG.toString('base64')}`;
  const r = await downloadImage(b64, { mediaDir: d, maxFiles: 20 });
  ok('下载成功', r.ok === true, r.error);
  const left = readdirSync(d);
  ok('仍然是 20 张（删了最老一张）', left.length === 20, `${left.length}`);
  ok('最老的 img-000 被删', !left.includes('img-000.jpg'));
  ok('新下载的在', left.some((f) => f.startsWith('img-17') || f.startsWith('img-18') || f.length > 20), left.slice(-2).join(','));
}

console.log(`\n${'='.repeat(52)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(52));
process.exit(fail === 0 ? 0 : 1);
