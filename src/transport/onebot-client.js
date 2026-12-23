// OneBot v11 反向/正向 WebSocket 客户端。
//
// 连接形态：本插件作为 WS 客户端，主动连到 OneBot 实现暴露的端点
// （SnowLuma / NapCat 侧配置为「正向 WebSocket 服务器」，默认 ws://127.0.0.1:3001）。
//
// 协议要点：
//   - 上行（我们发）：{"action": "...", "params": {...}, "echo": "<id>"}
//   - 下行（收到）：两种
//       a) 事件推送：{"post_type": "message"|"message_sent"|"notice"|"meta_event", ...}
//       b) 动作响应：{"status": "ok"|"failed", "retcode": 0, "data": {...}, "echo": "<id>"}
//   用 echo 把响应和请求对上，超时即失败。
//
// 断线重连：SnowLuma / NapCat 重启或 QQ 掉线后 WS 会断，这里做指数退避重连。

import { EventEmitter } from 'node:events';

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const DEFAULT_CALL_TIMEOUT_MS = 15000;

export class OneBotClient extends EventEmitter {
  #wsUrl;
  #token;
  #logger;
  #ws = null;
  #seq = 0;
  #pending = new Map(); // echo -> {resolve, reject, timer}
  #closed = false;
  #reconnectDelay = RECONNECT_MIN_MS;
  #reconnectTimer = null;
  #connected = false;
  #trace = () => {};

  constructor({ wsUrl, token, logger, trace }) {
    super();
    this.#wsUrl = wsUrl;
    this.#token = token || '';
    this.#logger = logger ?? console;
    // 连接状态只走 logger 的话，出问题时在 plugin.log 里什么都看不到
    // （DSH 的 logger 不落盘）。trace 才会写文件，所以两边都记一份。
    if (typeof trace === 'function') this.#trace = trace;
  }

  get connected() {
    return this.#connected;
  }

  // ── 连接管理 ────────────────────────────────────────────────

  start() {
    this.#closed = false;
    this.#connect();
  }

  async stop() {
    this.#closed = true;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    // 未完成的调用统一拒绝，避免调用方永久挂起
    for (const [, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(new Error('OneBot client stopped'));
    }
    this.#pending.clear();
    const ws = this.#ws;
    this.#ws = null;
    this.#connected = false;
    if (ws) {
      try {
        ws.close();
      } catch {
        // 关闭失败无所谓，进程会退出
      }
    }
  }

  #connect() {
    if (this.#closed) return;

    // 拼 token：OneBot 用 Authorization: Bearer <token>
    const headers = {};
    if (this.#token) headers['Authorization'] = `Bearer ${this.#token}`;

    let ws;
    try {
      ws = new WebSocket(this.#wsUrl, { headers });
    } catch (err) {
      this.#logger.warn?.(`[onebot] WebSocket 构造失败: ${err?.message || err}`);
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;

    ws.addEventListener('open', () => {
      this.#connected = true;
      this.#reconnectDelay = RECONNECT_MIN_MS;
      this.#logger.info?.(`[onebot] 已连接 ${this.#wsUrl}`);
      this.#trace(`[onebot] 已连接 ${this.#wsUrl}`);
      this.emit('connected');
    });

    ws.addEventListener('message', (ev) => {
      let payload;
      try {
        payload = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        this.#logger.warn?.('[onebot] 收到非 JSON 数据，已忽略');
        return;
      }
      this.#dispatch(payload);
    });

    ws.addEventListener('error', (ev) => {
      // WS 的 error 事件信息很少，真正的失败原因通常在 close 里
      this.#logger.warn?.(`[onebot] WS 错误: ${ev?.message ?? 'unknown'}`);
    });

    ws.addEventListener('close', (ev) => {
      const wasConnected = this.#connected;
      this.#connected = false;
      this.#ws = null;
      if (wasConnected) {
        this.#logger.warn?.(`[onebot] 连接断开 code=${ev.code} reason=${ev.reason || '(空)'}`);
        this.#trace(`[onebot] 连接断开 code=${ev.code} reason=${ev.reason || '(空)'}`);
      }
      this.emit('disconnected', { code: ev.code, reason: ev.reason });
      this.#scheduleReconnect();
    });
  }

  #scheduleReconnect() {
    if (this.#closed) return;
    const delay = this.#reconnectDelay;
    this.#reconnectDelay = Math.min(this.#reconnectDelay * 2, RECONNECT_MAX_MS);
    this.#logger.info?.(`[onebot] ${delay}ms 后重连...`);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#connect();
    }, delay);
    // 别让重连定时器阻止进程退出
    this.#reconnectTimer.unref?.();
  }

  // ── 下行分发 ────────────────────────────────────────────────

  #dispatch(payload) {
    // 动作响应：带 echo 且 status 字段
    if (payload && typeof payload.echo !== 'undefined' && payload.echo !== null) {
      const pending = this.#pending.get(String(payload.echo));
      if (pending) {
        this.#pending.delete(String(payload.echo));
        clearTimeout(pending.timer);
        if (payload.status === 'ok' || payload.retcode === 0) {
          pending.resolve(payload.data);
        } else {
          const msg = payload.wording || payload.message || `retcode=${payload.retcode}`;
          pending.reject(new Error(`OneBot 动作失败: ${msg}`));
        }
        return;
      }
      // 没人认领的 echo，可能是上一次进程残留的响应，忽略
      return;
    }

    // 事件推送
    const postType = payload?.post_type;
    if (postType === 'meta_event') {
      this.emit('meta', payload);
      return;
    }
    if (postType === 'message' || postType === 'message_sent') {
      this.emit('message', payload);
      return;
    }
    if (postType === 'notice') {
      this.emit('notice', payload);
      return;
    }
    if (postType === 'request') {
      this.emit('request', payload);
      return;
    }
    this.emit('other', payload);
  }

  // ── 动作调用 ────────────────────────────────────────────────

  /**
   * 调用一个 OneBot 动作。
   * @param {string} action 动作名，如 send_private_msg
   * @param {object} params 参数
   * @param {number} [timeoutMs] 超时
   * @returns {Promise<any>} 响应 data
   */
  call(action, params = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    if (!this.#ws || !this.#connected) {
      return Promise.reject(new Error('OneBot 未连接'));
    }
    const echo = `dsh-${++this.#seq}`;
    const body = JSON.stringify({ action, params, echo });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(echo);
        reject(new Error(`OneBot 动作超时: ${action} (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      this.#pending.set(echo, { resolve, reject, timer });
      try {
        this.#ws.send(body);
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(echo);
        reject(err);
      }
    });
  }

  // ── 便捷封装 ────────────────────────────────────────────────

  /** 发私聊消息；message 可以是字符串（自动转文字段）或消息段数组 */
  async sendPrivateMsg(userId, message) {
    return this.call('send_private_msg', {
      user_id: userId,
      message: normalizeMessage(message),
    });
  }

  /** 发群消息；message 同上 */
  async sendGroupMsg(groupId, message) {
    return this.call('send_group_msg', {
      group_id: groupId,
      message: normalizeMessage(message),
    });
  }

  async getLoginInfo() {
    return this.call('get_login_info', {}, 5000);
  }

  async getGroupInfo(groupId) {
    return this.call('get_group_info', { group_id: groupId }, 5000);
  }

  async getStrangerInfo(userId) {
    return this.call('get_stranger_info', { user_id: userId }, 5000);
  }

  /**
   * 好友列表。
   *
   * 主动搭话要「找没聊过的人也说话」时用得上——内存里的会话表只有聊过的人，
   * 重启还会清空，好友列表才是「有哪些人可以找」的权威来源。
   */
  async getFriendList() {
    return this.call('get_friend_list', {}, 10000);
  }
}

/** 字符串 → 文字段数组；段数组原样返回 */
function normalizeMessage(message) {
  if (typeof message === 'string') {
    return [{ type: 'text', data: { text: message } }];
  }
  if (Array.isArray(message)) return message;
  if (message && typeof message === 'object' && message.type) return [message];
  return [{ type: 'text', data: { text: String(message ?? '') } }];
}
