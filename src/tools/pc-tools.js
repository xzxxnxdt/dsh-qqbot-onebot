// 电脑操作工具：system_info / screenshot / media / open_app / power / control
//
// 全部走 pc.ps1，和原 bot 的 assistant.py 一一对应。
// 危险操作（power / control / admin）保留原 bot 的「确认码」机制：
// 第一次调用只生成确认码，用户回「确认 1234」才真执行。

import path from 'node:path';
import { callPc } from './pc-bridge.js';

// ── 确认码机制 ───────────────────────────────────────────────

const CONFIRM_SECONDS = 300;

export class ConfirmStore {
  #pending = new Map(); // sessionKey -> {name, args, desc, code, expireAt}

  /** 生成一个 4 位确认码并挂起，返回给用户看的话 */
  create(sessionKey, name, args, desc) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    this.#pending.set(sessionKey, {
      name,
      args,
      desc,
      code,
      expireAt: Date.now() + CONFIRM_SECONDS * 1000,
    });
    return `确认码 ${code}。回「确认 ${code}」我就动手，${Math.round(CONFIRM_SECONDS / 60)} 分钟有效。`;
  }

  has(sessionKey) {
    const p = this.#pending.get(sessionKey);
    if (!p) return false;
    if (Date.now() > p.expireAt) {
      this.#pending.delete(sessionKey);
      return false;
    }
    return true;
  }

  /** 校验并取出挂起的操作；code 为 null 表示只检查有没有 */
  take(sessionKey, code) {
    const p = this.#pending.get(sessionKey);
    if (!p) return null;
    if (Date.now() > p.expireAt) {
      this.#pending.delete(sessionKey);
      return null;
    }
    if (code != null && String(code) !== p.code) return null;
    this.#pending.delete(sessionKey);
    return p;
  }

  clear(sessionKey) {
    this.#pending.delete(sessionKey);
  }
}

// ── 工具实现 ─────────────────────────────────────────────────

export function makePcTools({ pcScript, dataDir, logger }) {
  const run = (action, arg = '', delay = 0) => callPc({ scriptPath: pcScript, action, arg, delay });

  return {
    /** 电脑状态：CPU / 内存 / 磁盘 / 开机时长 / 电量 */
    async systemInfo() {
      const { ok, data } = await run('info');
      if (!ok) return `没查到：${data.msg || '未知原因'}`;
      return formatInfo(data);
    },

    /** 截屏，返回本地文件路径（由 outbound 发送） */
    async screenshot() {
      const { ok, data } = await run('shot');
      if (!ok) return { ok: false, text: `截不了：${data.msg || '未知原因'}` };
      const file = data.path || data.file;
      if (!file) return { ok: false, text: '截屏成功但没拿到文件路径' };
      return { ok: true, text: '截好了，发给你。', file };
    },

    /** 音量 / 播放控制 */
    async media(action) {
      const { ok, data } = await run('media', action);
      if (!ok) return `没成功：${data.msg || '未知原因'}`;
      return mediaResultText(action, data);
    },

    /** 开软件 / 开网页 */
    async openApp(target) {
      const { ok, data } = await run('app', target);
      if (!ok) {
        const hint = data.hint || '';
        return hint ? `没找到：${hint}` : `没打开：${data.msg || '未知原因'}`;
      }
      // pc.ps1 的 app 返回：{ ok, kind:'exe'|'url'|'protocol', target, label, reused }
      // label 是友好名字（「记事本」），target 可能是 UWP 包名，所以优先用 label
      const name = data.label || data.name || data.target || target;
      const suffix = data.reused ? '（本来就开着，给你调出来了）' : '';
      return `开了：${name}${suffix}`;
    },

    /** 关机/重启/睡眠/锁屏（危险，要确认码） */
    async power(action, delay) {
      const { ok, data } = await run('power', action, delay || 0);
      if (!ok) return `没成功：${data.msg || '未知原因'}`;
      return data.msg || '好了';
    },

    /** 鼠标键盘（危险，要确认码） */
    async control(args) {
      // 先用 cursor 查坐标（pos 动作）
      if (args.action === 'pos') {
        const { ok, data } = await run('cursor');
        if (!ok) return `查不到坐标：${data.msg || '未知原因'}`;
        return `鼠标现在在 (${data.x}, ${data.y})`;
      }
      const arg = JSON.stringify(buildInputCmd(args));
      const { ok, data } = await run('input', arg);
      if (!ok) return `没成功：${data.msg || '未知原因'}`;
      return controlResultText(args.action);
    },

    /** 管理员 PowerShell（危险，要确认码 + UAC） */
    async admin(command) {
      const { ok, data } = await run('run', command);
      if (!ok) return `没成功：${data.msg || '未知原因'}`;
      const out = String(data.output || '').trim();
      return out ? `执行了。输出：${out.slice(0, 400)}` : '执行了，没有输出。';
    },
  };
}

// ── 结果文案（保持原 bot 的口吻） ───────────────────────────

function formatInfo(d) {
  // pc.ps1 -Action info 的真实字段（实测）：
  //   { ok, cpu_load, mem_total, mem_free, uptime_h, battery, os, computer,
  //     disks: [{ name:'C:', total_gb, free_gb }] }
  const parts = [];

  const cpu = num(d.cpu_load);
  if (cpu != null && cpu >= 0) parts.push(`CPU ${Math.round(cpu)}%`);

  const total = num(d.mem_total);
  const free = num(d.mem_free);
  if (total != null && free != null) {
    parts.push(`内存 ${(total - free).toFixed(1)}/${total.toFixed(0)}G`);
  } else if (total != null) {
    parts.push(`内存共 ${total.toFixed(0)}G`);
  }

  if (Array.isArray(d.disks)) {
    for (const disk of d.disks.slice(0, 3)) {
      if (!disk) continue;
      const drive = String(disk.name || disk.drive || '');
      const dFree = num(disk.free_gb ?? disk.freeGb);
      const dTotal = num(disk.total_gb ?? disk.totalGb);
      if (!drive) continue;
      if (dFree != null && dTotal != null) {
        parts.push(`${drive} ${dFree.toFixed(0)}/${dTotal.toFixed(0)}G`);
      } else if (dFree != null) {
        parts.push(`${drive} 剩 ${dFree.toFixed(0)}G`);
      }
    }
  }

  const up = num(d.uptime_h);
  if (up != null) {
    parts.push(up >= 24 ? `开机 ${(up / 24).toFixed(1)} 天` : `开机 ${up.toFixed(0)} 小时`);
  }

  if (d.battery != null) {
    const b = num(d.battery);
    parts.push(b != null && b >= 0 ? `电量 ${Math.round(b)}%` : '插着电，没有电池');
  }

  const body = parts.length ? parts.join('，') : JSON.stringify(d).slice(0, 200);
  return `${body}。`;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function mediaResultText(action, d) {
  switch (action) {
    case 'up':
      return '音量调大了。';
    case 'down':
      return '音量调小了。';
    case 'mute':
      return '静音了。';
    case 'play':
      return '播放。';
    case 'next':
      return '下一首。';
    case 'prev':
      return '上一首。';
    default:
      return d.msg || '好了。';
  }
}

function controlResultText(action) {
  switch (action) {
    case 'move':
      return '鼠标移过去了。';
    case 'click':
      return '点了一下。';
    case 'dblclick':
      return '双击了。';
    case 'drag':
      return '拖过去了。';
    case 'type':
      return '打好了。';
    case 'key':
      return '按了。';
    case 'scroll':
      return '滚了。';
    case 'wait':
      return '等了一下。';
    default:
      return '好了。';
  }
}

/** 把 control 参数翻译成 pc.ps1 的 input 命令格式 */
function buildInputCmd(args) {
  const a = args.action;
  const cmd = { action: a };
  if (a === 'move' || a === 'click' || a === 'dblclick') {
    cmd.x = Number(args.x);
    cmd.y = Number(args.y);
    if (args.button) cmd.button = args.button;
  } else if (a === 'drag') {
    cmd.x = Number(args.x);
    cmd.y = Number(args.y);
    cmd.x2 = Number(args.x2);
    cmd.y2 = Number(args.y2);
    if (args.button) cmd.button = args.button;
  } else if (a === 'type') {
    cmd.text = String(args.text || '').slice(0, 500);
  } else if (a === 'key') {
    cmd.key = String(args.key || '');
  } else if (a === 'scroll') {
    cmd.delta = Number(args.delta ?? -120);
  } else if (a === 'wait') {
    cmd.ms = Math.min(5000, Number(args.ms || 500));
  }
  return cmd;
}

// ── 工具定义（给模型看的 schema，与原 bot 完全一致） ─────────

export function pcToolDefs() {
  return [
    {
      name: 'system_info',
      description: '看电脑现在怎么样：CPU 占用、内存、各盘剩余空间、开机多久、电量。',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'screenshot',
      description: '截屏，把图发给主人。他说「看看我屏幕」「截个图」「屏幕上是啥」时用。',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'media',
      description: '音量 up / down / mute，播放控制 play / next / prev。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['up', 'down', 'mute', 'play', 'next', 'prev'] },
        },
        required: ['action'],
      },
    },
    {
      name: 'open_app',
      description:
        '打开软件或网址。target 直接用软件名，中文名就行，比如微信、QQ、记事本、计算器、' +
        '画图、设置、Steam、Edge、Chrome，也包括装在电脑上的其他程序和桌面快捷方式' +
        '（游戏、Photoshop、剪映之类，名字按桌面上的叫法写）。也可以给 http(s) 链接。' +
        '找不到会返回相近的名字，照着问主人一句是哪个，别硬猜。',
      parameters: {
        type: 'object',
        properties: { target: { type: 'string' } },
        required: ['target'],
      },
    },
    {
      name: 'power',
      description:
        '关机 shutdown / 重启 restart / 睡眠 sleep / 锁屏 lock / 取消关机 cancel。' +
        '关机、重启、睡眠会先要确认码，主人回「确认 1234」才真执行。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['lock', 'sleep', 'restart', 'shutdown', 'cancel'] },
          delay: { type: 'integer', description: '多少秒后执行，默认 30，最多 3600' },
        },
        required: ['action'],
      },
    },
    {
      name: 'control',
      description:
        '操控鼠标键盘，像人一样操作电脑（玩游戏、点按钮、填表）。' +
        'move 移动 / click 点击 / dblclick 双击 / drag 拖拽 / type 打字 / key 按键 / ' +
        'scroll 滚轮 / wait 等待 / pos 查当前坐标。' +
        '每次调用都会先要确认码，主人回「确认 1234」才真动。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['move', 'click', 'dblclick', 'drag', 'type', 'key', 'scroll', 'wait', 'pos'],
          },
          x: { type: 'integer', description: '目标 X 坐标' },
          y: { type: 'integer', description: '目标 Y 坐标' },
          x2: { type: 'integer', description: 'drag 的终点 X' },
          y2: { type: 'integer', description: 'drag 的终点 Y' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          text: { type: 'string', description: 'type 要打的字，最多 500' },
          key: {
            type: 'string',
            description: 'key 的键名：enter/tab/esc/space/backspace/up/down/left/right/f1-f12/单个字符',
          },
          delta: { type: 'integer', description: 'scroll 滚动量，负数向下，默认 -120' },
          ms: { type: 'integer', description: 'wait 毫秒，最多 5000' },
        },
        required: ['action'],
      },
    },
    {
      name: 'admin',
      description:
        '用管理员权限执行一条 PowerShell 命令（改系统设置、装服务、改注册表这类）。' +
        '会弹 UAC 让你点「是」，并且先要确认码。普通开关软件不要用它。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的 PowerShell 命令，一条，别太长' },
        },
        required: ['command'],
      },
    },
  ];
}

/** 需要确认码的工具及其描述文案 */
export const DANGEROUS = {
  power: (args) => {
    const names = { lock: '锁屏', sleep: '睡眠', restart: '重启', shutdown: '关机', cancel: '取消关机' };
    const n = names[args.action] || args.action;
    const d = Number(args.delay);
    const when = Number.isFinite(d) && d > 0 ? `${d} 秒后` : '';
    return `要${when}${n}，确定吗？`;
  },
  control: (args) => {
    const names = {
      move: '移动鼠标', click: '点击', dblclick: '双击', drag: '拖拽',
      type: '打字', key: '按键', scroll: '滚轮', wait: '等待', pos: '查坐标',
    };
    const n = names[args.action] || args.action;
    const extra = args.text ? `（${String(args.text).slice(0, 20)}）` : '';
    return `要${n}${extra}，确定吗？`;
  },
  admin: (args) => `要用管理员权限执行：${String(args.command || '').slice(0, 60)}`,
};
