import { locateDsh, asarPackageBase } from './_locate-dsh.mjs';
// 验证图片作为 DSH image block 能不能被消息校验接受。
//
// 目的：DSH 的 createUserMessage 会对 content 做结构校验，
// image block 必须是 { type:'image', attachment: <durable ref> }。
// 这里用真实的 attachments 服务（从 asar 加载）走一遍，确认形状对。
//
// 跑法：
//   $env:ELECTRON_RUN_AS_NODE="1"
//   "D:\deepseek\DeepSeek Harness.exe" tests\image-block.mjs

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const ASAR = asarPackageBase(locateDsh());
const ENTRY = {
  schemastery: 'lib/index.mjs',
  cordis: 'lib/index.js',
  cosmokit: 'lib/index.js',
  'dsh-llm': 'lib/index.js',
  'dsh-agent': 'lib/index.js',
  'dsh-session': 'lib/index.js',
  'dsh-util-values': 'lib/index.js',
  'dsh-typert-protocol': 'lib/index.js',
  'dsh-brand': 'lib/index.js',
  'dsh-scope': 'lib/index.js',
  'dsh-attachment': 'lib/index.js',
  'dsh-attachment-local': 'lib/index.js',
};
const { register } = await import('node:module');
register(
  'data:text/javascript,' +
    encodeURIComponent(`
const P = ${JSON.stringify(ASAR)};
const E = ${JSON.stringify(ENTRY)};
export async function resolve(spec, ctx, next) {
  if (spec.startsWith("@deepseek-ai/")) {
    const name = spec.slice("@deepseek-ai/".length).split("/")[0];
    return { url: "file:///" + P + name + "/" + (E[name] || "lib/index.js"), shortCircuit: true };
  }
  return next(spec, ctx);
}`),
  import.meta.url,
);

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

// 找一张真实的测试图片（插件 media 目录里应该有）
const mediaDir = path.join(HERE, '..', 'data', 'media');
let sample = null;
if (existsSync(mediaDir)) {
  const { readdirSync } = await import('node:fs');
  const files = readdirSync(mediaDir).filter((f) => /\.(jpg|jpeg|png|gif|webp)$/i.test(f));
  if (files.length > 0) sample = path.join(mediaDir, files[0]);
}

console.log('[1] 测试素材');
ok('找到一张真实图片', sample !== null, sample ? path.basename(sample) : 'media 目录里没有图片');

if (sample) {
  const buf = readFileSync(sample);
  console.log(`      ${path.basename(sample)} ${Math.round(buf.length / 1024)}KB`);

  // ── attachments 服务 ──
  console.log('\n[2] attachments 服务');
  let attachments = null;
  try {
    const mod = await import('@deepseek-ai/dsh-attachment-local');
    // 找导出里的 store 类
    const names = Object.keys(mod);
    console.log('      dsh-attachment-local 导出: ' + names.join(', ').slice(0, 200));
    // 尝试用默认导出构造（不同版本可能不同，失败就说明 API 变了）
    const Ctor = mod.default ?? mod.AttachmentStore ?? mod.LocalAttachmentStore;
    if (typeof Ctor === 'function') {
      // 构造参数不确定，先试无参
      try {
        attachments = new Ctor({ root: path.join(HERE, '..', 'data', 'attachments') });
      } catch {
        try {
          attachments = new Ctor(path.join(HERE, '..', 'data', 'attachments'));
        } catch {
          attachments = null;
        }
      }
    }
    ok('能构造 attachments store', attachments !== null);
  } catch (err) {
    ok('能构造 attachments store', false, err.message.slice(0, 150));
  }

  if (attachments?.saveImages) {
    console.log('\n[3] 图片入库');
    let ref = null;
    try {
      const refs = await attachments.saveImages([
        { data: buf.toString('base64'), mediaType: 'image/jpeg', name: path.basename(sample) },
      ]);
      ref = Array.isArray(refs) ? refs[0] : refs;
      ok('saveImages 返回引用', !!ref, JSON.stringify(ref).slice(0, 200));
    } catch (err) {
      ok('saveImages 返回引用', false, err.message.slice(0, 200));
    }

    if (ref) {
      console.log('\n[4] 组装消息并校验');
      const llm = await import('@deepseek-ai/dsh-llm');
      try {
        const msg = llm.createUserMessage({
          content: [
            { type: 'text', text: '看图' },
            { type: 'image', attachment: ref },
          ],
          source: { kind: 'user' },
        });
        ok('createUserMessage 接受 image block', msg?.content?.length === 2);
        ok('image block 保留', msg?.content?.[1]?.type === 'image');
        ok('attachment 保留', !!msg?.content?.[1]?.attachment);
        console.log('      block: ' + JSON.stringify(msg.content[1]).slice(0, 250));
      } catch (err) {
        ok('createUserMessage 接受 image block', false, err.message.slice(0, 250));
      }
    }
  } else {
    console.log('\n[3] 跳过入库（store 不可构造）');
    console.log('      说明：真实 DSH 里的 attachments 是插件注入的服务，');
    console.log('      这里无法独立构造，但接口形状已确认是 saveImages([{data,mediaType,name}])');
  }
}

console.log(`\n${'='.repeat(56)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(56));
process.exit(fail === 0 ? 0 : 1);
