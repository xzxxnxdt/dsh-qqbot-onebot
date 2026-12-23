// 出站：dsh 的 session/event → OneBot 发送。
//
// dsh 的事件流（ctx.on('session/event')）里，我们关心两类：
//   - assistant/message  —— 本轮的完整回复（content 是 block 数组，取 text）
//   - turn/end           —— 本轮结束，用于兜底/错误提示
//
// 官方插件走 sendMarkdown + 流式缓冲，那是因为 QQBot API 支持 markdown 和流式。
// OneBot 只有纯文本，所以这里直接发文本，按长度切分。

const DEFAULT_CHUNK = 4500;

/**
 * 从 dsh 事件里抽出纯文本。
 * content 可能是 [{type:'text',text:'...'}, ...]，也可能已经是字符串。
 */
export function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** 按长度切分，尽量在换行处断开，避免把一句话劈成两半 */
export function chunkText(text, limit = DEFAULT_CHUNK) {
  const s = String(text ?? '');
  if (!s) return [];
  if (s.length <= limit) return [s];

  const chunks = [];
  let rest = s;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut <= 0 || cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * 出站处理器。
 *
 * 注意：这里不做分段，也不直接发——把整段文本交给上层注入的 send，
 * 由它统一决定「要不要转语音 / 要不要附表情包 / 怎么分段」。
 * 这样 TTS 和表情包的逻辑只需要在一处实现。
 *
 * @param {object} deps
 * @param {(target: object, text: string, record: object) => Promise<void>} deps.send
 * @param {SessionManager} deps.manager
 * @param {object} deps.config
 * @param {object} deps.logger
 * @param {object} [deps.usage] token 用量统计（有就记，没有就跳过）
 */
export function createOutboundHandler({ send, manager, config, logger, trace, onTurnError, usage }) {
  const seen = new Set(); // 防止同一轮重复发送
  const t = typeof trace === 'function' ? trace : () => {};
  let dumpedShape = false;

  return async (session, event) => {
    const sessionId = session?.header?.id;

    // 用量要在「是不是我们的会话」判断之前记：后台 agent（念头/学习/自主活动）
    // 没有 record，但它们烧的 token 一样要算进去，不然账单少一大块。
    if (event?.type === 'assistant/message' && usage) {
      try {
        usage.record(event?.data?.usage ?? event?.usage);
      } catch (err) {
        logger.warn?.(`[outbound] 记用量失败: ${err?.message || err}`);
      }
    }

    if (!sessionId) {
      t(`outbound: 没有 sessionId，session=${JSON.stringify(Object.keys(session ?? {}))}`);
      return;
    }

    const record = manager.findBySessionId(sessionId);
    if (!record) {
      // 这个事件不是我们管理的会话（比如 DSH 界面里的对话、子 agent、念头 agent）。
      // 之前这里每次都记一行日志，GUI 一活跃就把 plugin.log 刷成几千行，
      // 真正有用的 QQ 日志全被埋掉。不是自己的会话就安静跳过。
      return;
    }

    // 记录每个事件的真实类型名，排查用
    t(`outbound 事件 type=${event?.type ?? event?.kind ?? '?'} keys=${Object.keys(event ?? {}).join(',')}`);

    if (event?.type === 'assistant/message') {
      // 一轮可能有多条 assistant 消息（工具调用后再回答）。
      // 用 seq 去重：每个事件在会话日志里 seq 唯一。
      const key = event.seq ?? event.id ?? event;
      if (seen.has(key)) return;
      seen.add(key);
      if (seen.size > 200) seen.clear();

      // 事件负载在 event.data 里，不在事件顶层。
      // 不同版本次级字段可能是 content / message.content / text，都试一遍。
      const data = event.data ?? {};
      // 第一次遇到 assistant/message 时把结构记下来，方便排查字段名
      if (!dumpedShape) {
        dumpedShape = true;
        try {
          t(`outbound: data 结构 ${JSON.stringify(data).slice(0, 600)}`);
        } catch {
          // 循环引用等序列化问题忽略
        }
      }
      const candidates = [
        data.content,
        data.message?.content,
        data.text,
        event.content, // 兼容老形态
      ];
      let text = '';
      for (const c of candidates) {
        const got = extractText(c).trim();
        if (got) {
          text = got;
          break;
        }
      }

      if (!text) {
        t(`outbound: 提取不到文本 data.keys=${Object.keys(data).join(',')}`);
        return;
      }

      t(`outbound: 准备发送 ${record.scope}:${record.peerId} ${text.length} 字`);
      try {
        await send(record.replyTarget, text, record);
        t('outbound: 已发送');
      } catch (err) {
        logger.error?.(`[outbound] 发送失败: ${err?.message || err}`);
        t(`outbound: 发送失败 ${err?.message || err}`);
      }
      return;
    }

    if (event?.type === 'turn/end') {
      // 同样是 event.data 里，不是事件顶层
      const data = event.data ?? {};
      const reason = data.reason ?? event.reason;
      // 只有明确的错误才提示用户，正常结束不打扰
      if (reason && reason.kind && reason.kind !== 'completed' && reason.kind !== 'aborted') {
        // 真正的原因在 reason.error.message 里，reason.message 通常是空的。
        // 只写 reason.kind 会得到「这轮出了点问题：error」这种没有信息量的提示。
        const detail = reason.error?.message || reason.message || reason.kind;
        // logger 走 DSH 自己的日志，用户找不到；trace 才落到 data/plugin.log，
        // 出问题时第一时间能查的就是这个文件。
        t(`[outbound] 本轮异常结束: ${detail}`);
        logger.warn?.(`[outbound] 本轮异常结束: ${detail}`);

        // DSH 有个全局的间歇性 bug：agent 某一轮会抛
        // `() => current could not be cloned`，而且和任何插件无关（GUI 会话
        // 也一样中招，只是 DSH 会自动重试）。QQ 会话的 turn 一旦 error 就结束，
        // 不会自动重试，所以这里对这类可重试的错误自动再投一次。
        if (typeof onTurnError === 'function') {
          try {
            await onTurnError(record, detail);
            return;
          } catch {
            // 重试失败就落回原来的提示
          }
        }

        try {
          await send(record.replyTarget, `（这轮出了点问题：${detail}）`, record);
        } catch {
          // 发送失败就只记日志，不再抛
        }
      }
    }
  };
}
