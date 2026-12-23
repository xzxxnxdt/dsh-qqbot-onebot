// 安卓真机/模拟器控制：走 adb，跟人一样「看屏幕 → 想一步 → 动手」。
//
// 为什么要有这层：让模型直接报像素坐标是最不靠谱的一步，差几十像素就点歪。
// 这里的做法跟 AppAgent 一样——`android_ui` 把可交互元素编上号、把编号画在
// 截图上，模型只要说「点 7 号」，再由这里换算成元素中心坐标，定位问题就没了。
// `android_tap` 直接收编号，连坐标都不用它碰。
//
// 三条命令通道（都是 adb）：
//   截图   adb exec-out screencap -p        → 二进制 PNG，直接收 buffer
//   操作   adb shell input tap/swipe/text/keyevent
//   控件树 adb shell uiautomator dump       → XML，这里解析成扁平列表
//
// 两个必须知道的坑：
//   1. PowerShell 里 `adb exec-out screencap -p > a.png` 会把二进制写坏（换行被
//      转换）。所以这里用 spawn 直接收 Buffer，不走任何 shell。
//   2. vivo / 小米有个单独的「USB 调试（安全设置）」开关，不开的话截图正常、
//      input tap/text 静默失败。踩到了症状就是「看得见点不动」。

import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
  statSync,
  readdirSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 本文件在 src/tools/ 下，脚本在插件根的 assets/ 下——往上两级。
// 写成一级会去找 src/assets/，症状是「叠图脚本没跑起来」。
// 导出是为了让测试能确认这个文件真的存在——路径错了要到真跑才炸，很难查。
export const ANNOTATOR = path.join(HERE, '..', '..', 'assets', 'annotate_ui.py');

/** 常用按键名 → Android keyevent 码 */
export const KEYS = {
  back: 4,
  home: 3,
  recents: 187,
  power: 26,
  wakeup: 224,
  sleep: 223,
  volume_up: 24,
  volume_down: 25,
  mute: 164,
  enter: 66,
  delete: 67,
  backspace: 67,
  tab: 61,
  esc: 111,
  space: 62,
  move_end: 123,
  move_home: 122,
  page_up: 92,
  page_down: 93,
  camera: 27,
  menu: 82,
  search: 84,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
};

/** adb shell 里把一个参数单引号包起来（POSIX 转义） */
export function shellQuote(s) {
  return `'${String(s ?? '').replace(/'/g, `'\\''`)}'`;
}

/**
 * uiautomator 的 bounds="[x1,y1][x2,y2]" → [x1,y1,x2,y2]。
 * 单独导出来是为了好测：这是最容易被不同 ROM 格式坑到的地方。
 */
export function parseBounds(raw) {
  const m = String(raw ?? '').match(/\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/);
  if (!m) return null;
  const [x1, y1, x2, y2] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return null;
  return [x1, y1, x2, y2];
}

/** 从 uiautomator 的 XML 里抽出可交互元素（扁平列表，编好号） */
export function parseUiXml(xml) {
  const out = [];
  if (!xml) return out;
  const seen = new Set();
  const re = /<node\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(String(xml))) !== null) {
    const attrs = {};
    const are = /(\w[\w-]*)="([^"]*)"/g;
    let a;
    while ((a = are.exec(m[1])) !== null) attrs[a[1]] = a[2];

    const bounds = parseBounds(attrs.bounds);
    if (!bounds) continue;
    const [x1, y1, x2, y2] = bounds;
    // 太小的（分割线、装饰）不用给模型看
    if (x2 - x1 < 4 || y2 - y1 < 4) continue;

    const clickable = attrs.clickable === 'true';
    const editable = attrs.editable === 'true';
    const scrollable = attrs.scrollable === 'true';
    const text = (attrs.text || '').trim();
    const desc = (attrs['content-desc'] || '').trim();
    // 既不点也不显示文字的纯容器，跳过
    if (!clickable && !editable && !scrollable && !text && !desc) continue;

    // 父子元素常常是同一个位置同一个意思，按「位置 + 文字」去重
    const key = `${x1},${y1},${x2},${y2}|${text}|${desc}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      n: out.length + 1,
      cls: attrs.class || '',
      pkg: attrs.package || '',
      rid: attrs['resource-id'] || '',
      text,
      desc,
      bounds: [x1, y1, x2, y2],
      center: [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)],
      clickable,
      editable,
      scrollable,
      enabled: attrs.enabled !== 'false',
    });
    if (out.length >= 200) break;
  }
  return out;
}

/** 一句话描述一个元素，给模型看的 */
export function describeElement(el) {
  const bits = [];
  if (el.text) bits.push(`文字「${el.text}」`);
  if (el.desc) bits.push(`描述「${el.desc}」`);
  if (!el.text && !el.desc && el.rid) bits.push(`id ${el.rid.split('/').pop()}`);
  const kind = el.editable ? '输入框' : el.scrollable ? '可滚动' : el.clickable ? '可点' : '信息';
  const name = bits.join(' ') || el.cls.split('.').pop();
  return `${el.n}. [${kind}] ${name} 位置(${el.bounds.join(',')})`;
}

/** 自动找 adb：配置里给了就用配置，否则按常见装法翻一圈 */
export function findAdb() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [
    process.env.ADB_PATH,
    path.join(local, 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    path.join(home, 'Downloads', 'platform-tools', 'adb.exe'),
    path.join(home, 'Downloads', 'platform-tools_r35.0.0-windows', 'platform-tools', 'adb.exe'),
    'C:\\platform-tools_r34.0.5-windows\\platform-tools\\adb.exe',
    'adb',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'adb') return c;
    try {
      if (existsSync(c)) return c;
    } catch {
      // 看不见就跳过
    }
  }
  return 'adb'; // 指望 PATH
}

/** 自动找能跑 Pillow 的 python */
export function findPython() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [
    process.env.QQBOT_PYTHON,
    path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    path.join(local, 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(local, 'Programs', 'Python', 'Python311', 'python.exe'),
    'python',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'python') return c;
    try {
      if (existsSync(c)) return c;
    } catch {
      // 看不见就跳过
    }
  }
  return 'python';
}

/**
 * 从 `adb devices` 的结果里挑一台用。
 *
 * 单独导出来是为了好测：多设备是这层最容易翻车的地方（同一台手机既插 USB
 * 又连无线就是两条记录，adb 会报 more than one device）。
 * 配置里给了 serial 就认死它；没给就挑第一台已经 `device` 状态的，
 * offline / unauthorized 的跳过。
 */
export function pickDevice(list, serial) {
  const arr = Array.isArray(list) ? list : [];
  const wanted = String(serial || '').trim();
  if (wanted) return arr.find((d) => d?.serial === wanted) ?? null;
  return arr.find((d) => d?.state === 'device') ?? null;
}

export class AndroidBridge {
  #adb;
  #serial;
  #logger;
  #python;
  #timeoutMs;
  #screenDir;
  #maxElements;
  #lastUi = null;

  constructor({ adb, serial, logger, python, timeoutMs = 20000, screenDir, maxElements = 60 } = {}) {
    this.#adb = adb || findAdb();
    this.#serial = String(serial || '').trim();
    this.#logger = logger;
    this.#python = python || findPython();
    this.#timeoutMs = Math.max(3000, Number(timeoutMs) || 20000);
    this.#screenDir = screenDir || path.join(HERE, '..', 'data', 'android');
    this.#maxElements = Math.max(8, Number(maxElements) || 60);
    try {
      mkdirSync(this.#screenDir, { recursive: true });
    } catch {
      // 建不了会在截图时暴露
    }
  }

  get adbPath() {
    return this.#adb;
  }

  get lastUi() {
    return this.#lastUi;
  }

  /** 跑一条 adb，返回 { ok, code, out: Buffer, err: string } */
  #run(args, { timeoutMs } = {}) {
    const ms = timeoutMs ?? this.#timeoutMs;
    return new Promise((resolve) => {
      const full = this.#serial ? ['-s', this.#serial, ...args] : args;
      let child;
      try {
        child = spawn(this.#adb, full, { windowsHide: true });
      } catch (err) {
        resolve({ ok: false, code: -1, out: Buffer.alloc(0), err: String(err?.message || err) });
        return;
      }
      const out = [];
      const err = [];
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish({ ok: false, code: -2, out: Buffer.concat(out), err: `adb 超时（${ms}ms）: ${full.join(' ')}` });
      }, ms);
      timer.unref?.();

      child.stdout?.on('data', (c) => out.push(c));
      child.stderr?.on('data', (c) => err.push(c));
      child.on('error', (e) => {
        clearTimeout(timer);
        finish({ ok: false, code: -1, out: Buffer.concat(out), err: String(e?.message || e) });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const errText = Buffer.concat(err).toString('utf8').trim();
        finish({ ok: code === 0, code: code ?? -1, out: Buffer.concat(out), err: errText });
      });
    });
  }

  /** 跑 adb shell，返回 stdout 文本 */
  async shell(cmd, opts = {}) {
    const r = await this.#run(['shell', cmd], opts);
    return { ...r, text: r.out.toString('utf8') };
  }

  /** 设备列表 [{serial, state, model}] */
  async devices() {
    const r = await this.#run(['devices', '-l']);
    const lines = r.out.toString('utf8').split(/\r?\n/).slice(1);
    return lines
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [serial, state, ...rest] = l.split(/\s+/);
        const model = (rest.find((p) => p.startsWith('model:')) || '').slice(6);
        return { serial, state, model };
      });
  }

  /** 确认有设备在线，不然后面全是白跑 */
  async ensureDevice() {
    const list = await this.devices();
    const mine = pickDevice(list, this.#serial);
    if (!mine) {
      const states = list.map((d) => `${d.serial}:${d.state}`).join(', ') || '（一个都没有）';
      throw new Error(`没有可用的安卓设备（${states}）。检查数据线，以及手机上「允许 USB 调试」点了吗`);
    }
    if (mine.state !== 'device') {
      throw new Error(`设备 ${mine.serial} 状态是 ${mine.state}，不是 device（未授权/离线）`);
    }
    // 认准这一台。不锁的话，同一台手机既插着 USB 又连着无线时会有两条记录，
    // 后面每条 adb 都报 more than one device——adb 不知道这是同一个手机。
    this.#serial = mine.serial;
    return mine;
  }

  /** 机型 / 分辨率这些 */
  async info() {
    await this.ensureDevice();
    const keys = {
      brand: 'ro.product.brand',
      model: 'ro.product.model',
      android: 'ro.build.version.release',
      sdk: 'ro.build.version.sdk',
    };
    const out = {};
    for (const [k, prop] of Object.entries(keys)) {
      const r = await this.shell(`getprop ${prop}`);
      if (!r.ok) throw new Error(`读机型失败（${prop}）：${r.err || r.text}`);
      out[k] = r.text.trim();
    }
    // 读出来全空多半是 adb 有问题（多设备没锁 serial 就是这个症状），
    // 别默默返回一堆空串让人以为手机就这样。
    if (!out.brand && !out.model) {
      throw new Error('读不到机型信息，adb 连接多半有问题');
    }
    const size = await this.shell('wm size');
    const m = size.text.match(/(\d+)x(\d+)/);
    if (m) out.size = `${m[1]}x${m[2]}`;
    const focused = await this.shell('dumpsys window | grep -E "mCurrentFocus|mFocusedApp" | head -2');
    out.focused = focused.text.trim().split(/\r?\n/)[0] || '';
    return out;
  }

  /** 截图，返回 png 路径 */
  async screencap(tag = 'screen') {
    await this.ensureDevice();
    const r = await this.#run(['exec-out', 'screencap', '-p'], { timeoutMs: this.#timeoutMs });
    // screencap 失败时输出的是错误文本，不是 PNG（PNG 头是 0x89 0x50 0x4E 0x47）
    if (!r.ok || r.out.length < 1000 || r.out[0] !== 0x89) {
      throw new Error(`截图失败：${r.err || r.out.toString('utf8').slice(0, 120)}`);
    }
    const file = path.join(this.#screenDir, `${String(tag).replace(/[^\w-]/g, '')}-${Date.now()}-${randomUUID().slice(0, 6)}.png`);
    writeFileSync(file, r.out);
    return file;
  }

  async tap(x, y) {
    await this.ensureDevice();
    const r = await this.shell(`input tap ${Math.round(x)} ${Math.round(y)}`);
    if (!r.ok) throw new Error(`点击失败：${r.err || r.text}`);
    return true;
  }

  async swipe(x1, y1, x2, y2, durationMs = 300) {
    await this.ensureDevice();
    const r = await this.shell(
      `input swipe ${Math.round(x1)} ${Math.round(y1)} ${Math.round(x2)} ${Math.round(y2)} ${Math.round(durationMs)}`,
    );
    if (!r.ok) throw new Error(`滑动失败：${r.err || r.text}`);
    return true;
  }

  /** 按名字或数字按一个键 */
  async key(key) {
    await this.ensureDevice();
    const code = typeof key === 'number' ? key : KEYS[String(key || '').toLowerCase()];
    if (!code) throw new Error(`不认识的按键「${key}」，可用：${Object.keys(KEYS).join('/')}`);
    const r = await this.shell(`input keyevent ${code}`);
    if (!r.ok) throw new Error(`按键失败：${r.err || r.text}`);
    return code;
  }

  /**
   * 输入文字。
   *
   * 分三档，因为 Android 的 `input text` 只认 ASCII：
   *   1. 纯 ASCII        → input text（最快）
   *   2. 装了 ADBKeyboard → 广播投递，支持中文
   *   3. 都不行           → 报清楚该怎么办，绝不假装输进去了
   */
  /**
   * 当前有没有输入框拿到焦点。
   *
   * 为什么必须先查：ADBKeyboard 是靠广播把字塞进「当前焦点输入框」的。
   * 没有焦点时广播照样返回成功，但字哪儿也没去——这是最容易误判成
   * 「输入成功」的地方（实测踩过：广播 result=0，屏幕上啥也没有）。
   */
  async hasInputFocus() {
    const r = await this.shell('dumpsys input_method | grep -E "mInputShown|mServedView"');
    return /mInputShown=true/.test(r.text) || /mServedView=(?!null)\S/.test(r.text);
  }

  /**
   * 找一个能打字的输入框，返回元素（带 center）。
   *
   * 优先 editable=true；有些 ROM（比如 vivo 设置页）把搜索框标成
   * clickable 的 EditText，editable 是 false，所以退一步按类名找。
   */
  async findInputBox() {
    const ui = await this.dumpUi({ tag: 'find-input' });
    const els = ui.elements;
    const byEditable = els.find((e) => e.editable && e.enabled);
    if (byEditable) return { el: byEditable, ui };
    const byClass = els.find((e) => /EditText|SearchView|AutoComplete/i.test(e.cls) && e.enabled);
    if (byClass) return { el: byClass, ui };
    return { el: null, ui };
  }

  /**
   * 输入文字。
   *
   * 分三档，因为 Android 的 `input text` 只认 ASCII：
   *   1. 纯 ASCII        → input text（最快）
   *   2. 装了 ADBKeyboard → 广播投递，支持中文
   *   3. 都不行           → 报清楚该怎么办，绝不假装输进去了
   *
   * 中文这条路有个前提：得先有输入框拿到焦点。没有焦点就自动找一个点进去，
   * 点完再确认一次焦点，还不行就老实报错。
   */
  async inputText(text, { autoFocus = true } = {}) {
    await this.ensureDevice();
    const s = String(text ?? '');
    if (!s) return { method: 'none', ok: false, note: '空文本' };

    // eslint-disable-next-line no-control-regex
    if (!/[^\x00-\x7F]/.test(s)) {
      // Android 的 input 把 %s 当空格，其余特殊字符要转义
      const escaped = s.replace(/%/g, '\\%').replace(/ /g, '%s').replace(/["'\\$`()|&;<>]/g, '\\$&');
      const r = await this.shell(`input text ${shellQuote(escaped)}`);
      return { method: 'input', ok: r.ok, note: r.ok ? '' : r.err || r.text };
    }

    // 中文：看有没有 ADBKeyboard
    const pkgs = await this.shell('pm list packages');
    if (!/adbkeyboard/i.test(pkgs.text)) {
      return {
        method: 'unsupported',
        ok: false,
        note:
          '手机上没法输入中文：Android 的 input text 只认 ASCII。' +
          '装个 ADBKeyboard（开源，一个 apk）就能输中文：adb install ADBKeyboard.apk，' +
          '然后手机设置里把它选成输入法。英文数字不受影响。',
      };
    }

    // 没有焦点就先点一个输入框进去
    let focused = await this.hasInputFocus();
    if (!focused && autoFocus) {
      const { el, ui } = await this.findInputBox();
      if (el) {
        await this.tap(el.center[0], el.center[1]);
        // 输入法弹出来要点时间，等一小会儿再确认
        await new Promise((r) => setTimeout(r, 1200));
        focused = await this.hasInputFocus();
      } else if (ui?.elements?.some((e) => /WebView/i.test(e.cls))) {
        // 网页里的输入框 uiautomator 读不到（整页就是一个 WebView），
        // 但用户可能已经点进去了。这种情况不拦，直接试一把广播。
        this.#logger?.info?.('[android] 页面上只有 WebView，直接尝试广播输入');
        focused = true;
      }
    }
    if (!focused) {
      return {
        method: 'adbkeyboard',
        ok: false,
        note:
          '没有输入框拿到焦点，中文打不进去。先 android_ui 看一眼，' +
          '点中要输入的那个框（比如搜索框）再调 android_text。',
      };
    }

    const r = await this.shell(`am broadcast -a ADB_INPUT_TEXT --es msg ${shellQuote(s)}`);
    // 广播返回 OK 不代表字一定进去了：焦点在的话基本都能进，
    // 但网页输入框这类读不到焦点的场景只能「发出去了」。
    // 这里如实说清楚，别把「发出去了」一口咬定成「输入成功」。
    return {
      method: 'adbkeyboard',
      ok: r.ok,
      note: r.ok ? '' : r.err || r.text,
      uncertain: !(await this.hasInputFocus()),
    };
  }

  /** 已装的可启动应用 */
  async listApps(query = '') {
    await this.ensureDevice();
    const r = await this.shell('pm list packages -3');
    const all = r.text
      .split(/\r?\n/)
      .map((l) => l.replace(/^package:/, '').trim())
      .filter(Boolean)
      .sort();
    const q = String(query || '').trim().toLowerCase();
    return q ? all.filter((p) => p.toLowerCase().includes(q)) : all;
  }

  /** 打开一个 App（包名） */
  async openApp(pkg) {
    await this.ensureDevice();
    const p = String(pkg || '').trim();
    if (!p) throw new Error('没给包名');
    const r = await this.shell(`monkey -p ${shellQuote(p)} -c android.intent.category.LAUNCHER 1`);
    if (!r.ok || /No activities found/i.test(r.text + r.err)) {
      throw new Error(`打不开 ${p}（包名不对，或者它没有启动界面）`);
    }
    return true;
  }

  async stopApp(pkg) {
    await this.ensureDevice();
    const r = await this.shell(`am force-stop ${shellQuote(String(pkg || '').trim())}`);
    return r.ok;
  }

  /**
   * 截图 + 控件树 + 编号叠图。
   *
   * 返回元素列表（带编号、文字、bounds、中心点）和两张图的路径：
   *   screen   原图，模型可以直接看
   *   annotated 编号叠在上面的那张，模型照着说「点 N 号」就行
   */
  async dumpUi({ tag = 'ui' } = {}) {
    await this.ensureDevice();
    const screenFile = await this.screencap(tag);

    const dump = await this.shell('uiautomator dump /sdcard/ui.xml');
    const pull = await this.shell('cat /sdcard/ui.xml');
    let xml = pull.text;
    if (!xml.includes('<node')) {
      // 有些 ROM 上 dump 的提示串是 UI hierchary dumped to: /sdcard/ui.xml
      const alt = await this.shell('uiautomator dump /dev/tty');
      xml = alt.text;
    }
    if (!xml.includes('<node')) {
      throw new Error(`拿不到控件树：${(dump.err || dump.text || pull.err).slice(0, 160)}`);
    }

    const elements = parseUiXml(xml).slice(0, this.#maxElements);
    // 重新编号，保证是 1..N 连续的
    elements.forEach((el, i) => {
      el.n = i + 1;
    });

    const annotatedFile = await this.annotate(screenFile, elements).catch((err) => {
      this.#logger?.warn?.(`[android] 编号叠图失败（不影响使用）: ${err?.message || err}`);
      return null;
    });

    this.#lastUi = { at: Date.now(), elements, screenFile, annotatedFile };
    return this.#lastUi;
  }

  /** 把编号画到截图上（走 Python + Pillow；没 Pillow 就退化成只给列表） */
  async annotate(screenFile, elements) {
    const out = screenFile.replace(/\.png$/i, '-num.png');
    const jsonFile = screenFile.replace(/\.png$/i, '.json');
    writeFileSync(jsonFile, JSON.stringify(elements), 'utf8');
    const r = await this.#runPython([ANNOTATOR, screenFile, out, jsonFile]);
    try {
      unlinkSync(jsonFile);
    } catch {
      // ignore
    }
    if (!r.ok) throw new Error(r.err || '叠图脚本没跑起来');
    if (!existsSync(out) || statSync(out).size < 1000) throw new Error('叠图脚本没出图');
    return out;
  }

  #runPython(args) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(this.#python, args, { windowsHide: true });
      } catch (err) {
        resolve({ ok: false, err: String(err?.message || err) });
        return;
      }
      const err = [];
      let settled = false;
      const finish = (v) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish({ ok: false, err: '叠图脚本超时' });
      }, 20000);
      timer.unref?.();
      child.stdout?.on('data', () => {});
      child.stderr?.on('data', (c) => err.push(c));
      child.on('error', (e) => {
        clearTimeout(timer);
        finish({ ok: false, err: String(e?.message || e) });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        finish({ ok: code === 0, err: Buffer.concat(err).toString('utf8').trim() });
      });
    });
  }

  /** 按上一次 android_ui 的编号点元素；编号过期就报错，不瞎猜 */
  async tapElement(n) {
    const ui = this.#lastUi;
    if (!ui) throw new Error('还没有控件树，先跑一次 android_ui');
    if (Date.now() - ui.at > 5 * 60 * 1000) {
      throw new Error('控件树是 5 分钟前的了，界面多半变了，重新跑一次 android_ui');
    }
    const el = ui.elements.find((e) => e.n === Number(n));
    if (!el) throw new Error(`没有 ${n} 号元素（这次一共有 ${ui.elements.length} 个）`);
    await this.tap(el.center[0], el.center[1]);
    return el;
  }

  /** 按方向滑动，省得模型算坐标 */
  async swipeDir(dir, ratio = 0.6, durationMs = 300) {
    await this.ensureDevice();
    const size = await this.shell('wm size');
    const m = size.text.match(/(\d+)x(\d+)/);
    if (!m) throw new Error('拿不到屏幕尺寸');
    const w = Number(m[1]);
    const h = Number(m[2]);
    const cx = Math.round(w / 2);
    const cy = Math.round(h / 2);
    const d = Math.max(0.2, Math.min(0.9, Number(ratio) || 0.6));
    const span = Math.round(Math.min(w, h) * d / 2);
    const map = {
      up: [cx, cy + span, cx, cy - span],
      down: [cx, cy - span, cx, cy + span],
      left: [cx + span, cy, cx - span, cy],
      right: [cx - span, cy, cx + span, cy],
    };
    const pts = map[String(dir || '').toLowerCase()];
    if (!pts) throw new Error('方向只能是 up/down/left/right');
    await this.swipe(pts[0], pts[1], pts[2], pts[3], durationMs);
    return { dir, size: `${w}x${h}` };
  }

  /** 清掉旧截图，别把 data/android 撑爆 */
  cleanup(maxFiles = 60) {
    try {
      const files = readdirSync(this.#screenDir)
        .filter((f) => /\.(png|json)$/i.test(f))
        .map((f) => {
          const full = path.join(this.#screenDir, f);
          try {
            return { full, mtime: statSync(full).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => a.mtime - b.mtime);
      const excess = files.length - Math.max(5, Number(maxFiles) || 60);
      for (let i = 0; i < excess; i += 1) {
        try {
          unlinkSync(files[i].full);
        } catch {
          // ignore
        }
      }
      return excess > 0 ? excess : 0;
    } catch {
      return 0;
    }
  }
}

/** 把 UI 元素列表渲染成给模型看的文本 */
export function renderUiList(ui) {
  if (!ui?.elements?.length) return '（这一页没有可交互元素）';
  return ui.elements.map(describeElement).join('\n');
}
