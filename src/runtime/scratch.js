// 后台临时 agent 池（自主思考、自主活动、自主学习共用）。
//
// 两个功能的创建逻辑一模一样，区别只有 key 和提示词，所以共用一份。
// 固定 sessionKey 是为了重启后能 resume，不然每次跑都新建一个会话。
// handle 必须留住，dispose 时要还回去，不然句柄会一直挂着。

export function createScratchPool({ ctx, agents, manager, config, selfId, pluginRoot }) {
  const scratch = new Map(); // key -> { agent, handle }

  /**
   * 取一个后台临时 agent（没有就建）。key 决定 sessionKey 和缓存槽位。
   *
   * 固定 sessionKey 是为了重启后能 resume，不然每次跑都新建一个会话，
   * 后台 agent 会越攒越多。
   */
  async function ensureScratchAgent(key) {
    const cached = scratch.get(key);
    if (cached?.agent) return cached.agent;

    const route = await manager.resolveRoute();
    const sessionId = manager.deriveSessionId(`onebot:${selfId || 'default'}:${key}:self`);
    const meta = { cwd: config.cwd || pluginRoot };

    const setup = config.preset ? await (async () => {
      let presets;
      try {
        presets = ctx.get('agentPresets');
      } catch {
        return undefined;
      }
      if (!presets) return undefined;
      try {
        const resolved = await presets.resolve(config.preset);
        return async (agentCtx) => {
          await presets.mount(agentCtx, resolved.id);
        };
      } catch {
        return undefined;
      }
    })() : undefined;

    // 先生成选项再决定 create / resume：两者要的参数不完全一样。
    const baseOpts = {};
    if (route) baseOpts.agentOptions = route;
    if (setup) baseOpts.setup = setup;

    // 固定 sessionId 意味着会话会一直存在：不能直接 create（会抛
    // "session ... already exists"）。正确顺序是：先看在跑没有 → resume → create。
    // session-manager.getOrCreate 也是这个顺序，这里之前漏了「看在跑没有」。
    // 漏掉的那步导致 12-17、12-18、12-22 共 5 次自主活动失败。
    let made;
    let live;
    try {
      live = agents.get?.(sessionId);
    } catch {
      live = undefined;
    }
    if (live) {
      made = { agent: live };
    } else {
      try {
        made = await agents.resume({ ...baseOpts, resumeSessionId: sessionId });
      } catch {
        made = await agents.create({ ...baseOpts, sessionId, meta });
      }
    }
    scratch.set(key, { agent: made.agent, handle: made });
    return made.agent;
  }

  /**
   * 让一个后台临时 agent 跑一轮，收它的文字回复。
   *
   * 这类 agent 没有 outbound 记录（它不发 QQ 消息），只能截 session/event
   * 里 assistant/message 的 text block。按 sessionId 过滤，别把 QQ 会话的
   * 回复串进来。
   */
  async function runScratchAgent(key, prompt) {
    const sessionId = manager.deriveSessionId(`onebot:${selfId || 'default'}:${key}:self`);
    const agent = await ensureScratchAgent(key);
    let text = '';
    const off = ctx.on('session/event', (session, event) => {
      const sid = session?.header?.id ?? session?.sessionId ?? session?.id;
      if (sid && sid !== sessionId) return;
      if (event?.type !== 'assistant/message') return;
      const data = event.data ?? {};
      const c = data.content ?? data.message?.content ?? data.text;
      if (Array.isArray(c)) {
        const t = c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
        if (t) text = t;
      } else if (typeof c === 'string') {
        text = c;
      }
    });
    try {
      const llm = await import('@deepseek-ai/dsh-llm');
      agent.followup(llm.createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      }));
      await agent.whenIdle?.();
    } finally {
      if (typeof off === 'function') off();
    }
    return text;
  }

  /** 插件停止时把后台 agent 的句柄都还回去 */
  async function disposeAll() {
    for (const [key, slot] of scratch) {
      try {
        await slot.handle?.dispose?.();
      } catch {
        // ignore
      }
      scratch.delete(key);
    }
  }

  return { ensureScratchAgent, runScratchAgent, disposeAll };
}
