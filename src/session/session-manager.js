// SessionManager —— QQ peer → dsh Agent 的映射与生命周期。
//
// 设计照着官方 @tencent-connect/dsh-qqbot 的 SessionManager，
// 只把 sessionKey 的组成从 openid 换成 QQ 号/群号：
//
//   sessionKey = onebot:${selfId}:${scope}:${peerId}
//     scope='c2c'   → peerId = 用户 QQ 号
//     scope='group' → peerId = 群号
//
// SessionId 由 sessionKey 做 SHA-256 确定性派生，保证：
//   - 同一个用户/群始终路由到同一个会话
//   - 重启后能按 key 恢复历史
//
// 闲置回收：超过 sessionIdleTimeout 没有消息的会话会被 dispose，
// 避免长期运行内存无限增长。

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * resume 多久没响应就当它死了。
 *
 * 正常 resume 是毫秒级的（读个文件）。会卡住只有一种情况：会话文件还在，
 * 但内容和 DSH 的内部状态对不上——比如文件被外部改过或换成了空壳。
 * 那时 resume 既不 resolve 也不 reject，表现就是「收到消息但不回复」。
 *
 * 15 秒足够区分「慢」和「死了」，也不会让用户等太久。
 */
const RESUME_TIMEOUT_MS = 15000;

export class SessionManager {
  #sessions = new Map();
  #ctx;
  #agents;
  #config;
  #logger;
  #evictTimer = null;
  #lastActivity = new Map();

  constructor(ctx, agents, config, logger) {
    this.#ctx = ctx;
    this.#agents = agents;
    this.#config = config;
    this.#logger = logger ?? console;
    this.#startEvictor();
  }

  // ── sessionKey / sessionId ─────────────────────────────────

  sessionKey(scope, peerId) {
    return `onebot:${this.#config.selfId || 'default'}:${scope}:${peerId}`;
  }

  deriveSessionId(sessionKey) {
    const hash = createHash('sha256').update(sessionKey).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
  }

  /**
   * 把坏掉的会话文件挪到一边，让下次 resume 立刻失败。
   *
   * 什么时候需要：会话文件还在，但内容和 DSH 的内部状态对不上。
   * 这时 resume 既不返回也不抛错，整轮对话卡死——用户看到的就是
   * 「消息发出去了，但一直没回复」。
   *
   * 挪走之后 resume 会报「文件不存在」，那是快速失败，走新建分支就正常了。
   * 文件不删，放到 .broken 后缀旁边，出问题还能捞回来。
   */
  #quarantineSessionFile(sessionId, reason) {
    try {
      const base = process.env.DSH_HOME
        || `${process.env.USERPROFILE || process.env.HOME || '.'}/.dsh`;
      // 会话目录名是把 cwd 转义得来的，这里直接扫一遍找
      const root = `${base}/sessions`;
      if (!fs.existsSync(root)) return;
      for (const dir of fs.readdirSync(root)) {
        const file = `${root}/${dir}/${sessionId}/session.v4.jsonl.zstd`;
        if (!fs.existsSync(file)) continue;
        const dst = `${file}.broken-${Date.now()}`;
        fs.renameSync(file, dst);
        this.#logger.warn?.(
          `[session] 会话 ${sessionId} 卡死（${reason}），已隔离为 ${dst.split(/[\\/]/).pop()}，将新建`,
        );
        return;
      }
    } catch (err) {
      this.#logger.warn?.(`[session] 隔离会话文件失败: ${err?.message || err}`);
    }
  }

  /** 给一个可能永远不 settle 的 promise 加超时 */
  #withTimeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref?.();
      promise.then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); },
      );
    });
  }

  // ── 会话获取 ───────────────────────────────────────────────

  /**
   * 获取或创建会话。
   * 顺序：进程内复用 → resume 已持久化会话 → 新建。
   */
  async getOrCreate(scope, peerId, senderId, replyTarget) {
    const key = this.sessionKey(scope, peerId);
    const existing = this.#sessions.get(key);
    if (existing) {
      existing.replyTarget = replyTarget;
      existing.lastActivity = Date.now();
      this.#lastActivity.set(key, Date.now());
      return existing;
    }

    const sessionId = this.deriveSessionId(key);
    this.#logger.info?.(`[session] getOrCreate key=${key} sessionId=${sessionId}`);

    let agent;
    let handle;
    let created = false;

    // 先看进程内是否已有同 id 的活 agent（多进程场景下可能没有）
    let live;
    try {
      live = this.#agents.get?.(sessionId);
    } catch {
      live = undefined;
    }

    if (live) {
      agent = live;
      this.#logger.info?.(`[session] 复用活跃 agent key=${key}`);
    } else {
      // 尝试 resume 已持久化的会话
      let resumeErr = null;
      try {
        // resume 也要带上 route：否则会话恢复后同样缺 {{model}}，
        // 下一轮又会「本轮运行失败」
        const resumeRoute = await this.#route(scope, peerId);
        const resumeOpts = { resumeSessionId: sessionId };
        if (resumeRoute) resumeOpts.agentOptions = resumeRoute;
        // 排查用：resume 的 options 里只要混进函数，DSH 后面 clone 就失败
        this.#assertCloneable(resumeOpts, key);
        // resume 可能既不返回也不抛错——会话文件还在、但内容和 DSH 的
        // 内部状态对不上时就会这样卡死，表现为「收到消息但一直不回复」。
        // 加个超时，卡住就当恢复失败，走新建分支。
        const resumed = await this.#withTimeout(
          this.#agents.resume(resumeOpts),
          RESUME_TIMEOUT_MS,
          `resume 超时 ${sessionId}`,
        );
        agent = resumed.agent;
        handle = resumed;
        // 会话里可能记着一个已经被删掉的 provider/model，恢复后顺手修掉
        await this.#healModelRoute(agent, resumeRoute);
        this.#logger.info?.(`[session] 已恢复 key=${key}`);
      } catch (err) {
        // 恢复失败（会话不存在/格式不符/卡死）→ 新建
        resumeErr = err;

        // 卡死时把坏掉的会话文件挪走，再用**原 id** 重建。
        //
        // 为什么是挪走文件而不是换 id：id 是从 sessionKey 哈希出来的，
        // 换了 id 就相当于每次重启都开新会话，聊天记录会散成一堆碎片
        // （DSH 界面里就是这个观感，之前攒了 16 个）。原 id 稳定，
        // 文件没了 resume 会立刻失败，新建就成功了——这是实测有效的做法。
        //
        // 只在「超时」时挪。其他失败（文件本来就不存在）不用管。
        const stuck = /超时/.test(String(err?.message || ''));
        if (stuck) {
          this.#quarantineSessionFile(sessionId, err?.message);
        }

        const route = await this.#route(scope, peerId);
        // cwd 决定 agent 的工作目录：工具读写、相对路径都基于它。
        // 不能直接用 process.cwd()——DSH 进程的 cwd 是 profile 目录
        // （C:\Users\xxx\.dsh\profiles\desktop），那不是合法工作区，
        // agent 在里面跑会被沙箱拒。所以优先用配置值，其次用插件自己的目录。
        const meta = { cwd: this.#config.cwd || this.#defaultCwd() };
        if (this.#config.preset) meta.agentPreset = this.#config.preset;
        const opts = { sessionId, meta };
        if (route) opts.agentOptions = route;
        const setup = await this.#composePreset();
        if (setup) opts.setup = setup;

        this.#logger.info?.(
          `[session] 新建 key=${key} cwd=${meta.cwd} preset=${this.#config.preset ?? 'none'} route=${route ? `${route.provider}/${route.model}` : '(未解析到)'}`,
        );
        // 排查用：create 的参数里只要有一个字段 clone 不了，
        // DSH 后面整轮会失败且只报一句没有信息量的 "could not be cloned"。
        // 这里提前自检，把具体是哪个字段揪出来。
        this.#assertCloneable(opts, key);
        // resume 失败是正常的（首次会话必然失败），只有 debug 才记
        if (resumeErr && this.#config.debug) {
          this.#logger.debug?.(`[session] resume 未命中: ${resumeErr?.message || resumeErr}`);
        }

        try {
          const made = await this.#agents.create(opts);
          agent = made.agent;
          handle = made;          created = true;
        } catch (err) {
          // 建会话失败必须抛出去，让上层给用户一个明确的失败回复，
          // 而不是静默什么都不发（那就是"无法正常对话"的观感）
          this.#logger.error?.(
            `[session] 创建 agent 失败 key=${key} cwd=${meta.cwd}: ${err?.message || err}`,
          );
          throw err;
        }
      }
    }

    // 恢复出来的会话可能带着已经不存在的工作目录（插件目录改名、项目挪位置）。
    // DSH 每轮装配 system prompt 时会 stat 这个目录，目录没了就整轮失败。
    await this.#healWorkingDirectory(agent);

    const record = {
      sessionKey: key,
      sessionId,
      agent,
      handle: handle ?? { agent, dispose: async () => {} },
      replyTarget,
      scope,
      peerId,
      senderId,
      lastActivity: Date.now(),
      created,
    };
    this.#sessions.set(key, record);
    this.#lastActivity.set(key, Date.now());
    return record;
  }

  /**
   * 解析 agent 该用哪个 provider/model。
   *
   * 这里必须给出具体值，不能返回 undefined 交给宿主兜底。
   * 原因：DSH 的 system prompt 里有 {{model}} 这类模板变量，
   * 装配时需要真实的模型名；拿不到就会报
   *   prompt variable "{{model}}" has no value
   * 整轮直接失败——这正是之前「本轮运行失败」的根因。
   *
   * 优先级：插件配置 > 宿主 agentDefaultModel 服务。
   */
  async #route(scope, peerId) {
    const { provider, model } = this.#config;
    if (provider && model) {
      return { provider, model };
    }

    // 从宿主的 agentDefaultModel 服务取
    const fromHost = await this.#hostDefaultModel(provider, model);
    if (fromHost) return fromHost;

    // 兜底：只用配置里给的一半（缺的一半留空，交给宿主）
    if (provider || model) {
      return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
    }
    return undefined;
  }

  /**
   * 逐个字段自检能不能 structuredClone。
   *
   * 为什么需要：DSH 内部会对 agent options 做 structuredClone，一旦碰上函数
   * 就抛 `could not be cloned`——但报错里不带字段名，根本没法定位。
   * 这里提前跑一遍，把出问题的字段名（含嵌套路径）打进日志。
   */
  #assertCloneable(obj, key) {
    const walk = (value, path) => {
      if (value === null || value === undefined) return;
      const t = typeof value;
      if (t === 'function' || t === 'symbol' || t === 'bigint') {
        this.#logger.error?.(`[session] ${key} 的 ${path} 不能 clone（类型 ${t}）`);
        return;
      }
      if (t !== 'object') return;
      try {
        structuredClone(value);
      } catch (err) {
        this.#logger.error?.(
          `[session] ${key} 的 ${path} 不能 structuredClone：${err?.message || err}`,
        );
        // 继续往下钻，找到具体是哪个子字段
      }
      for (const [k, v] of Object.entries(value)) {
        walk(v, path ? `${path}.${k}` : k);
      }
    };
    walk(obj, '');
  }

  /**
   * 修掉「恢复出来的会话记着一个已经不存在的 provider/model」。
   *
   * 为什么会坏：
   *   会话里持久化了 modelSelection.lastUsed。provider 后来被删掉（换渠道、
   *   清理配置、临时试过别的模型），这个值就变成悬空的。DSH 恢复会话后
   *   拿它去发请求，provider 查不到，整轮直接失败，报的还是
   *   `() => current could not be cloned` 这种完全看不出原因的消息。
   *
   * 修法：拿 llm.listProviders() 对一下，provider 不在了就用当前有效路由覆盖。
   * 只在真失效时动手，正常的会话不碰。
   */
  async #healModelRoute(agent, route) {
    if (!route?.provider) return;
    let llm;
    try {
      llm = this.#ctx.get('llm');
    } catch {
      return;
    }
    if (!llm) return;

    // 先看会话记的是什么
    let remembered;
    try {
      remembered = agent.session?.header?.config;
    } catch {
      return;
    }
    const wantProvider = remembered?.provider;
    if (!wantProvider || wantProvider === route.provider) return;

    // 这个 provider 现在还存不存在
    let providers;
    try {
      providers = await llm.listProviders();
    } catch {
      return;
    }
    const names = new Set(
      (Array.isArray(providers) ? providers : []).map((p) =>
        typeof p === 'string' ? p : String(p?.id ?? p?.name ?? ''),
      ),
    );
    if (names.size === 0) return;
    if (names.has(wantProvider)) return;

    // 悬空了：把会话切到当前有效路由
    try {
      agent.session.append('model/selection', {
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      });
      this.#logger.warn?.(
        `[session] 会话记录的模型 ${wantProvider}/${remembered?.model ?? '?'} 已不存在，改用 ${route.provider}/${route.model}`,
      );
    } catch (err) {
      this.#logger.debug?.(`[session] 修正模型记录失败: ${err?.message || err}`);
    }
  }

  /** 读宿主的默认模型选择 */
  async #hostDefaultModel(wantProvider, wantModel) {
    let svc;
    try {
      svc = this.#ctx.get('agentDefaultModel');
    } catch {
      return undefined;
    }
    if (!svc) return undefined;

    // 不同版本暴露的接口不一样，挨个试。注意顺序很重要：
    // 必须优先用返回「值」的方法（currentSelection/current），
    // 绝不能碰 svc.config——那是 schemastery 的配置对象，
    // 它的字段是带 .get() 的配置项（不是字符串），直接塞进 agentOptions
    // 会被 DSH structuredClone 拒掉，整轮报 "could not be cloned"。
    let picked;
    try {
      if (typeof svc.currentSelection === 'function') picked = await svc.currentSelection();
      else if (typeof svc.resolve === 'function') picked = await svc.resolve();
      else if (typeof svc.current === 'function') picked = await svc.current();
      else if (typeof svc.get === 'function') picked = await svc.get();
    } catch {
      picked = undefined;
    }
    if (!picked) return undefined;

    // 拿到的东西必须是纯字符串；是别的类型就说明取错了接口
    const p = wantProvider || (typeof picked.provider === 'string' ? picked.provider : undefined);
    const m = wantModel || (typeof picked.model === 'string' ? picked.model : undefined);
    if (!p || !m) return undefined;

    const route = { provider: p, model: m };
    if (typeof picked.reasoningEffort === 'string' && picked.reasoningEffort) {
      route.reasoningEffort = picked.reasoningEffort;
    }
    this.#logger.info?.(
      `[session] 解析到 route: provider=${JSON.stringify(p)} model=${JSON.stringify(m)}` +
        (route.reasoningEffort !== undefined
          ? ` reasoningEffort=${JSON.stringify(route.reasoningEffort)}`
          : ''),
    );
    return route;
  }

  /**
   * 公开的模型路由解析（供自主思考这类需要"临时起一个 agent"的功能用）。
   * 只返回 provider/model，不带 baseUrl/apiKey。
   */
  async resolveRoute() {
    return this.#route('mind', 'self');
  }

  /**
   * 给识图工具解析一个可用的视觉模型调用参数。
   *
   * 返回 { baseUrl, apiKey, model } 或 undefined。
   * 从宿主的 llm 服务里查 provider 的 baseURL 和 key——不同版本 API 不一样，
   * 所以这里做的是「尽力而为」的探测，拿不到就让工具报「没有视觉模型」。
   */
  async resolveRouteForVision() {
    const route = await this.#route('c2c', 'vision-probe');
    if (!route?.model) return undefined;

    let llm;
    try {
      llm = this.#ctx.get('llm');
    } catch {
      llm = undefined;
    }
    if (!llm) return undefined;

    // 尝试从 llm 服务拿 provider 的接入信息
    try {
      let info;
      if (typeof llm.resolveProvider === 'function') {
        info = await llm.resolveProvider(route.provider);
      } else if (typeof llm.provider === 'function') {
        info = await llm.provider(route.provider);
      } else if (typeof llm.getProvider === 'function') {
        info = await llm.getProvider(route.provider);
      }
      if (!info) return undefined;

      const baseUrl = info.baseUrl || info.baseURL || info.apiBase;
      const apiKey = info.apiKey || info.key || info.token;
      if (!baseUrl || !apiKey) return undefined;

      return { baseUrl, apiKey, model: route.model };
    } catch (err) {
      this.#logger?.debug?.(`[session] 视觉路由解析失败: ${err?.message || err}`);
      return undefined;
    }
  }

  /**
   * agent 的默认工作目录。
   *
   * 不用 process.cwd()：DSH 进程的 cwd 是 profile 目录
   * （如 C:\Users\xxx\.dsh\profiles\desktop），那不是合法工作区，
   * agent 在里头跑工具会被沙箱拒绝，表现为「本轮运行失败」。
   * 优先用插件目录（插件就在工作区里），退回用户主目录。
   */
  #defaultCwd() {
    if (this.#config.pluginRoot) return this.#config.pluginRoot;
    try {
      // 本文件在 <pluginRoot>/src/session/session-manager.js
      // '../../' 就是插件根目录
      return fileURLToPath(new URL('../../', import.meta.url));
    } catch {
      return process.env.USERPROFILE || process.cwd();
    }
  }

  async #composePreset() {
    if (!this.#config.preset) return undefined;
    let presets;
    try {
      presets = this.#ctx.get('agentPresets');
    } catch {
      return undefined;
    }
    if (!presets) return undefined;
    try {
      const resolved = await presets.resolve(this.#config.preset);
      return async (agentCtx) => {
        await presets.mount(agentCtx, resolved.id);
      };
    } catch (err) {
      this.#logger.warn?.(
        `[session] preset ${this.#config.preset} 不可用: ${err?.message || err}`,
      );
      return undefined;
    }
  }

  /**
   * 修掉「恢复出来的会话指向一个已经不存在的目录」。
   *
   * 为什么会坏：
   *   会话文件头里存着创建时的 cwd。插件目录改过名、
   *   或者项目被挪走之后，这个 cwd 就失效了。
   *
   * 为什么只有一部分人坏：
   *   坏的是「那个时间点建过会话的人」。其他人的会话是新目录建的，
   *   所以看起来一切正常——这就是「主人能用、别人不能用」的真正原因，
   *   跟权限、跟主人身份都没有关系。
   *
   * 为什么必须在这里修：
   *   DSH 的 workingDirectory 服务每轮装配 system prompt 都会 stat 一次目录，
   *   目录不存在就直接抛 working-directory 错误，整轮失败、一个字都不回。
   *   那个服务自己会尝试回退到 header.cwd，但 header.cwd 本身就是坏的那个，
   *   所以它救不了自己，只能在外面把会话的当前目录先改对。
   *
   * 修法：调 workingDirectory.set()，它会把新的 cwd 写进会话事件流，
   * 是持久的、模型也能看到的那种改法，不是临时糊一层。
   */
  async #healWorkingDirectory(agent) {
    let wd;
    try {
      wd = this.#ctx.get('workingDirectory');
    } catch {
      return;
    }
    if (!wd?.get || !wd?.set) return;

    const wanted = this.#config.cwd || this.#defaultCwd();
    let current;
    try {
      current = wd.get(agent.session);
    } catch {
      return;
    }
    if (!current) return;

    // 目录还在就什么都不用做，别平白往事件流里塞变更
    if (this.#dirExists(current)) return;

    try {
      const applied = await wd.set(agent, wanted);
      this.#logger.warn?.(
        `[session] 工作目录失效，已从 ${current} 改为 ${applied || wanted}`,
      );
    } catch (err) {
      // 改不动也要说清楚，否则下一轮还是同样的失败
      this.#logger.error?.(
        `[session] 修复工作目录失败（${current} → ${wanted}）: ${err?.message || err}`,
      );
    }
  }

  /** 目录是否真实存在（同步，只为判断要不要动手） */
  #dirExists(dir) {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  }

  // ── 查询 ───────────────────────────────────────────────────

  findBySessionId(sessionId) {
    for (const record of this.#sessions.values()) {
      if (record.sessionId === sessionId) return record;
    }
    return undefined;
  }

  /** 按 agent 实例反查会话（注入 scope prompt 用） */
  findByAgent(agent) {
    for (const record of this.#sessions.values()) {
      if (record.agent === agent) return record;
    }
    return undefined;
  }

  /**
   * 当前活跃会话列表（主动搭话用）。
   * 返回的每项带 speak(seed) 方法，由插件注入。
   */
  activeSessions() {
    const now = Date.now();
    const out = [];
    for (const [key, record] of this.#sessions) {
      const last = this.#lastActivity.get(key) ?? record.lastActivity ?? now;
      out.push({
        key,
        scope: record.scope,
        peerId: record.peerId,
        sessionId: record.sessionId,
        lastActivity: last,
        lastMessage: record.lastMessage,
        speak: async (seed) => {
          if (typeof this.onSpeak === 'function') {
            await this.onSpeak(record, seed);
          }
        },
      });
    }
    return out;
  }

  /** 记录最近一条用户消息（给主动搭话当上下文） */
  noteMessage(record, text) {
    if (!record) return;
    record.lastMessage = String(text || '').slice(0, 120);
    record.lastActivity = Date.now();
    this.#lastActivity.set(record.sessionKey, record.lastActivity);
  }

  get size() {
    return this.#sessions.size;
  }

  // ── 生命周期 ───────────────────────────────────────────────

  /** 移除会话（/new 用）：换一个新 sessionId，下条消息重建 */
  async remove(scope, peerId) {
    const key = this.sessionKey(scope, peerId);
    const record = this.#sessions.get(key);
    this.#sessions.delete(key);
    this.#lastActivity.delete(key);
    if (!record) return;
    try {
      record.agent.cancel?.({ kind: 'user' });
    } catch {
      // 取消失败不影响后续 dispose
    }
    await record.handle.dispose?.().catch?.(() => {});
    this.#logger.info?.(`[session] 已移除 key=${key}`);
  }

  /** 清理闲置会话 */
  #startEvictor() {
    const timeout = Number(this.#config.sessionIdleTimeout ?? 1800000);
    if (!Number.isFinite(timeout) || timeout <= 0) return;
    const tick = Math.max(30000, Math.min(timeout / 4, 300000));

    this.#evictTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, record] of this.#sessions) {
        const last = this.#lastActivity.get(key) ?? record.lastActivity;
        if (now - last < timeout) continue;
        this.#sessions.delete(key);
        this.#lastActivity.delete(key);
        this.#logger.info?.(`[session] 闲置回收 key=${key}`);
        try {
          record.agent.cancel?.({ kind: 'user' });
        } catch {
          // ignore
        }
        void record.handle.dispose?.().catch?.(() => {});
      }
    }, tick);
    this.#evictTimer.unref?.();
  }

  /** 插件卸载时全部释放 */
  async disposeAll() {
    if (this.#evictTimer) {
      clearInterval(this.#evictTimer);
      this.#evictTimer = null;
    }
    const records = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#lastActivity.clear();
    for (const r of records) {
      try {
        r.agent.cancel?.({ kind: 'user' });
      } catch {
        // ignore
      }
    }
    await Promise.allSettled(records.map((r) => r.handle.dispose?.()));
    this.#logger.info?.(`[session] 全部释放 count=${records.length}`);
  }
}

export { SESSION_ID_RE };
