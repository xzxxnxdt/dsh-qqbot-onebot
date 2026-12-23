// 系统提示词拼装。
//
// QQ 会话的系统提示词只留人设 + 运行时附加信息。
// 为什么不能「追加」：DSH 默认系统提示词带一整套编码助手指令（7000+ 字），
// 追加在末尾时模型先读到「我是编码助手」，回复就会端着 DSH 的腔调。
// 所以这里把 sections 整体替换成只含人设这一段，contexts/tools/variables 不动。

import fs from 'node:fs';
import { formatNow } from '../tools/register.js';

/**
 * 注册 system-prompt/assemble 钩子（每轮重新拼装，所以时间每轮刷新）。
 *
 * @param {object} deps
 * @param {import('cordis').Context} deps.ctx
 * @param {object} deps.manager         SessionManager
 * @param {(id: string) => boolean} deps.isOwner
 * @param {object} deps.memory / mind / learning / autonomous / usage
 * @param {object} deps.config
 * @param {object} deps.logger
 * @param {(msg: string) => void} deps.trace
 * @param {(where: string, err: unknown) => void} deps.logError
 * @param {string} deps.personaFile
 */
export function setupSystemPrompt({
  ctx,
  manager,
  isOwner,
  memory,
  mind,
  learning,
  autonomous,
  usage,
  config,
  logger,
  trace,
  logError,
  personaFile,
}) {
  if (config.personaFile === false) return;

  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const base = await next();
    const agent = context?.agent;
    if (!agent) return base;

    const record = manager.findByAgent(agent);
    // 不是 QQ 会话，原样放行——DSH 界面里的对话还是该按编码助手来
    if (!record) return base;

    try {
      let text = '';
      try {
        text = fs.readFileSync(personaFile, 'utf8').trim();
      } catch (err) {
        logger.warn?.(`[im-onebot] 读人设失败 ${personaFile}: ${err?.message || err}`);
      }
      if (!text) return base;

      const extras = [];
      // 时间放最前面：她一睁眼就该知道现在几点。
      // 用口语化的写法而不是 ISO 时间戳：模型看到「晚上23:40」才会有
      // 「该睡了吧」的反应。
      extras.push(`【现在】${formatNow()}`);

      // 第一层：身份卡。她必须知道现在在跟谁说话。
      // 只给身份和关系，爱好走记忆系统，见 memory.js。
      const who = record.scope === 'group'
        ? `QQ群 ${record.peerId} 里`
        : `私聊，对方 QQ ${record.peerId}`;
      const ownerTag = isOwner(String(record.peerId)) ? '，是你主人' : '';
      extras.push(`【现在跟你说话的人】${who}${ownerTag}。`);

      const scopePrompt = record.scope === 'group' ? config.groupPrompt : config.directPrompt;
      if (scopePrompt) extras.push(scopePrompt);
      // 三层记忆：pinned 全文 + 目录 + 关系
      const memoryText = memory.textFor(record.sessionKey);
      if (memoryText) extras.push(memoryText);
      // 她脑子里正在转的事
      const mindText = mind.textFor(record.sessionKey);
      if (mindText) extras.push(mindText);
      // 她自己学来的说法（流行语、梗、别人的口癖）
      const learnedText = learning.textFor();
      if (learnedText) extras.push(learnedText);
      // 她最近自己跑去干的事（翻手机、查东西），让她记得自己干过
      const autoText = autonomous.textFor();
      if (autoText) extras.push(autoText);
      // 花了多少 token。只在她被问到时用得上，不主动提。
      const usageText = usage.textFor();
      if (usageText) extras.push(usageText);

      const full = extras.length > 0 ? `${text}\n${extras.join('\n')}` : text;

      // 只留人设这一段；interpolate: false 防止记忆文本里的花括号被当模板变量。
      return {
        ...base,
        sections: [{ name: 'qqbot:persona', order: 85, interpolate: false, text: full }],
      };
    } catch (err) {
      logError('拼装系统提示词失败', err);
      trace(`拼装系统提示词失败: ${err?.stack || err?.message || err}`);
      return base;
    }
  });
}
