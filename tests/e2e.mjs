import { locateDsh, asarPackageBase } from './_locate-dsh.mjs';
// 端到端验证：在 DSH 的模块解析语义下加载插件，走完整消息链路。
//
// 为什么要 loader.mjs：
//   插件里 import '@deepseek-ai/dsh-llm' 这类裸包名，在 DSH 里由
//   PluginPackages 的 installRuntimeInterception 解析到 asar 内部。
//   独立进程没有这层拦截，所以这里用 module.register 复刻同样的映射。
//
// 验证内容：
//   1. 插件能被加载，导出契约正确
//   2. apply() 能完成装配（注册 session/event、system-prompt/assemble、生命周期）
//   3. 假 OneBot 推一条私聊消息 → agent.followup 收到正确 body
//   4. 模拟 assistant/message 事件 → 插件真的往 OneBot 发了消息
//
// 跑法（必须用 Electron-as-Node，它支持读 asar）：
//   $env:ELECTRON_RUN_AS_NODE="1"
//   "D:\deepseek\DeepSeek Harness.exe" tests/e2e.mjs

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ASAR = asarPackageBase(locateDsh());

// 各包的真实入口（从各自 package.json 的 exports/main 读出来，这里预先固定）
const ASAR_AGGREGATE = {
  schemastery: 'lib/index.mjs',
  cordis: 'lib/index.js',
  cosmokit: 'lib/index.js',
  'dsh-llm': 'lib/index.js',
  'dsh-agent': 'lib/index.js',
  'dsh-session': 'lib/index.js',
  'dsh-util-values': 'lib/index.js',
  'dsh-typert-protocol': 'lib/index.js',
};

// ── 先装解析拦截：@deepseek-ai/X → asar 内真实入口 ───────────
await installAsarResolution(ASAR);

async function installAsarResolution(prefix) {
  const { register } = await import('node:module');

  const hooks = `
const PREFIX = ${JSON.stringify(prefix)};
const AGGR = ${JSON.stringify(ASAR_AGGREGATE)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@deepseek-ai/")) {
    const parts = specifier.split("/");
    const name = parts[1];
    const entry = AGGR[name] || "lib/index.js";
    return { url: "file:///" + PREFIX + name + "/" + entry, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
  register('data:text/javascript,' + encodeURIComponent(hooks), import.meta.url);
}

// ── 测试框架 ────────────────────────────────────────────────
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

// ── 假 OneBot 服务端 ────────────────────────────────────────
const PORT = 38012;
const received = [];

const server = createServer((req, res) => {
  res.writeHead(404);
  res.end();
});
const sockets = new Set();

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const accept = createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  sockets.add(socket);

  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < off + 2) return;
        len = buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) return;
        len = Number(buf.readBigUInt64BE(off));
        off += 8;
      }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) return;
        mask = buf.subarray(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (masked && mask) {
        const o = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i += 1) o[i] = payload[i] ^ mask[i % 4];
        payload = o;
      }
      buf = buf.subarray(off + len);
      if (opcode === 0x1) {
        const text = payload.toString('utf8');
        received.push(text);
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          continue;
        }
        // 所有动作都回 ok
        sendFrame(
          socket,
          JSON.stringify({
            status: 'ok',
            retcode: 0,
            data: { message_id: 9001, user_id: 10000001, nickname: '测试昵称' },
            echo: msg.echo,
          }),
        );
      } else if (opcode === 0x8) {
        socket.end();
      }
    }
  });
  socket.on('error', () => {});
});

function sendFrame(socket, text) {
  const data = Buffer.from(text, 'utf8');
  const len = data.length;
  let header;
  if (len < 126) header = Buffer.from([0x81, len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(Buffer.concat([header, data]));
}

function pushEvent(obj) {
  for (const s of sockets) sendFrame(s, JSON.stringify(obj));
}

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
console.log(`[e2e] 假 OneBot 服务端 :${PORT}`);

// ── 加载插件 ────────────────────────────────────────────────
console.log('\n[1] 加载插件');
const PLUGIN = process.env.QQBOT_PLUGIN_PATH
  || pathToFileURL(path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-qqbot-onebot', 'src', 'index.js')).href;
let mod;
try {
  mod = await import(PLUGIN);
  ok('import 成功', true);
  ok('name = im-onebot', mod.name === 'im-onebot');
  ok('inject 含 agents', mod.inject?.includes('agents'));
  ok('apply 是函数', typeof mod.apply === 'function');
  ok('Config 存在', mod.Config != null);
} catch (err) {
  ok('import 成功', false, err.message.slice(0, 300));
  console.log(err.stack?.split('\n').slice(0, 5).join('\n'));
  process.exit(1);
}

// ── 造假 ctx ────────────────────────────────────────────────
const listeners = new Map();
const effects = [];
const logs = { info: [], warn: [], error: [] };

const fakeAgent = {
  session: { header: { id: null }, events: [] },
  followups: [],
  idleCalls: 0,
  followup(msg) {
    this.followups.push(msg);
  },
  async whenIdle() {
    this.idleCalls += 1;
  },
  cancel() {},
};

const agents = {
  get: () => undefined,
  async resume() {
    throw new Error('no persisted session');
  },
  async create(opts) {
    fakeAgent.session.header.id = opts.sessionId;
    return { agent: fakeAgent, dispose: async () => {} };
  },
};

const ctx = {
  logger: {
    info: (...a) => logs.info.push(a.join(' ')),
    warn: (...a) => logs.warn.push(a.join(' ')),
    error: (...a) => logs.error.push(a.join(' ')),
    debug: () => {},
  },
  agents,
  on(ev, fn) {
    if (!listeners.has(ev)) listeners.set(ev, []);
    listeners.get(ev).push(fn);
    return () => {};
  },
  effect(fn) {
    effects.push(fn());
    return () => {};
  },
  get() {
    return undefined;
  },
};

// ── 跑 apply ────────────────────────────────────────────────
console.log('\n[2] apply() 装配');
const config = {
  wsUrl: `ws://127.0.0.1:${PORT}`,
  token: 'test',
  selfId: '10000001',
  requireMention: true,
  textChunkLimit: 4500,
  sessionIdleTimeout: 1800000,
  historyLimit: 10,
  access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] },
  debug: false,
};
try {
  await mod.apply(ctx, config);
  ok('apply 不抛错', true);
  ok('注册了 session/event', (listeners.get('session/event') ?? []).length > 0);
  ok('注册了 system-prompt/assemble', (listeners.get('system-prompt/assemble') ?? []).length > 0);
  ok('注册了生命周期 effect', effects.length > 0);
} catch (err) {
  ok('apply 不抛错', false, err.message.slice(0, 300));
  console.log(err.stack?.split('\n').slice(0, 6).join('\n'));
  process.exit(1);
}

// 等 WS 连上
await new Promise((r) => setTimeout(r, 400));

// ── 入站：推一条私聊消息 ────────────────────────────────────
console.log('\n[3] 入站：私聊消息 → agent.followup');
pushEvent({
  post_type: 'message',
  message_type: 'private',
  sub_type: 'friend',
  self_id: 10000001,
  user_id: 10000002,
  message_id: 5555,
  sender: { nickname: '主人' },
  message: [{ type: 'text', data: { text: '今天好累啊' } }],
  time: Math.floor(Date.now() / 1000),
});

await new Promise((r) => setTimeout(r, 500));

ok('followup 被调用', fakeAgent.followups.length === 1, `实际 ${fakeAgent.followups.length} 次`);
if (fakeAgent.followups.length > 0) {
  const m = fakeAgent.followups[0];
  ok('消息 role=user', m.role === 'user');
  ok('content 是数组', Array.isArray(m.content));
  ok('正文透传到 agent', m.content[0]?.text === '今天好累啊', JSON.stringify(m.content[0]));
  ok('消息被冻结', Object.isFrozen(m));
}
ok('等待本轮收敛（whenIdle）', fakeAgent.idleCalls === 1);

// ── 出站：模拟 assistant/message ───────────────────────────
console.log('\n[4] 出站：assistant 回复 → OneBot 发送');
const sid = fakeAgent.session.header.id;
ok('会话 id 已建立', typeof sid === 'string' && sid.length > 0, String(sid));

const before = received.length;
const outbound = (listeners.get('session/event') ?? [])[0];
try {
  await outbound(
    { header: { id: sid } },
    {
      type: 'assistant/message',
      content: [{ type: 'text', text: '又加班？那破班辞了算了' }],
    },
  );
  ok('出站处理不抛错', true);
} catch (err) {
  ok('出站处理不抛错', false, err.message.slice(0, 200));
}

await new Promise((r) => setTimeout(r, 300));

const newMsgs = received.slice(before).map((s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
});
const sendAction = newMsgs.find((m) => m?.action === 'send_private_msg');
ok('真的发出了 send_private_msg', !!sendAction, JSON.stringify(newMsgs.map((m) => m?.action)));
if (sendAction) {
  ok('发给了正确的 QQ', String(sendAction.params.user_id) === '10000002');
  ok('发送内容符合人设口味', sendAction.params.message?.[0]?.data?.text === '又加班？那破班辞了算了');
}

// ── 群聊 @ 判定 ─────────────────────────────────────────────
console.log('\n[5] 群聊触发规则');
const afterGroup = fakeAgent.followups.length;

// 没 @ → 不该触发
pushEvent({
  post_type: 'message',
  message_type: 'group',
  self_id: 10000001,
  group_id: 777,
  user_id: 111,
  message_id: 6001,
  sender: { card: '路人' },
  message: [{ type: 'text', data: { text: '随便聊聊' } }],
  time: Math.floor(Date.now() / 1000),
});
await new Promise((r) => setTimeout(r, 400));
ok('群里没 @ 不触发', fakeAgent.followups.length === afterGroup);

// @ 了 → 触发
pushEvent({
  post_type: 'message',
  message_type: 'group',
  self_id: 10000001,
  group_id: 777,
  user_id: 111,
  message_id: 6002,
  sender: { card: '路人' },
  message: [
    { type: 'at', data: { qq: '10000001' } },
    { type: 'text', data: { text: ' 在吗' } },
  ],
  time: Math.floor(Date.now() / 1000),
});
await new Promise((r) => setTimeout(r, 500));
ok('群里 @ 了就触发', fakeAgent.followups.length === afterGroup + 1);
if (fakeAgent.followups.length > afterGroup) {
  const body = fakeAgent.followups[afterGroup].content[0]?.text ?? '';
  ok('群聊 body 带发送者标签', body.includes('[路人(111)]'), body);
  ok('群聊 body 标了 @你', body.includes('[@你]'), body);
}

// ── 收尾 ────────────────────────────────────────────────────
console.log('\n[6] 关闭');
try {
  await effects[0]?.();
  ok('dispose 不抛错', true);
} catch (err) {
  ok('dispose 不抛错', false, err.message.slice(0, 150));
}

for (const s of sockets) {
  try {
    s.destroy();
  } catch {
    // ignore
  }
}
server.close();

console.log(`\n${'='.repeat(54)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log('='.repeat(54));
if (fail > 0) {
  console.log('\n--- 日志（warn/error） ---');
  for (const l of [...logs.warn, ...logs.error].slice(0, 10)) console.log('  ' + l);
}
process.exit(fail === 0 ? 0 : 1);
