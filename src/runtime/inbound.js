// 入站处理：QQ 消息 → 拼 body（文字 + 图片）→ 交给 agent。
//
// 从 index.js 里抽出来的；行为没变。
//   - handleInbound：过滤、@ 判定、确认码、卡片拦截、建会话、投递
//   - allowed：访问控制
//   - buildBody：群聊历史 + 发送者标签 + 正文 + 图片
//   - toImageBlocks：本地图片 → DSH image content block

import fs from 'node:fs';
import path from 'node:path';

import {
  parseMessageSegments,
  shouldHandle,
  replyTargetOf,
  senderNameOf,
} from '../transport/message.js';
import { downloadImage, sniffImageMime } from '../tools/vision.js';
import { runConfirmed, matchConfirm } from '../tools/register.js';

export function createInboundHandler(deps) {
  const {
    ctx,
    config,
    selfId,
    dataDir,
    logger,
    trace,
    logError,
    manager,
    history,
    chatlog,
    memory,
    confirm,
    pcTools,
    android,
    isOwner,
    sendText,
    lastMessage,
  } = deps;

  async function handleInbound(event) {
    if (event.post_type === 'message_sent') return;
    if (selfId && String(event.user_id) === selfId) return;

    const scope = event.message_type === 'group' ? 'group' : 'c2c';
    const peerId = scope === 'group' ? String(event.group_id) : String(event.user_id);
    if (!allowed(scope, peerId)) return;

    const isGroup = scope === 'group';
    const parsed = parseMessageSegments(event.message, { selfId });
    const atSelf = parsed.atSelf.some((qq) => qq === String(selfId));

    // 追踪每一步，出错时能知道卡在哪
    trace(`收到 ${scope}:${peerId} text="${parsed.text.slice(0, 40)}" at=${atSelf}`);

    // 群聊没 @ → 只记历史
    if (isGroup && !shouldHandle(event, { selfId, requireMention: config.requireMention !== false })) {
      if (parsed.text) {
        history.push(selfId, peerId, { name: senderNameOf(event), content: parsed.text });
        // 这些没 @ 她的发言恰恰是「别人怎么说话」最全的样本，学习要用
        chatlog.push({
          scope,
          peerId,
          who: senderNameOf(event),
          text: parsed.text,
        });
      }
      trace('群里没@，只记历史，不触发');
      return;
    }

    const replyTarget = replyTargetOf(event);
    const userKey = `onebot:${selfId}:${scope}:${peerId}`;

    // 确认码：要在进 agent 之前拦。只有主人能确认危险操作。
    const code = matchConfirm(parsed.text);
    if (code) {
      if (!isOwner(String(event.user_id))) {
        trace('非主人发确认码，忽略');
        return;
      }
      if (confirm.has(userKey)) {
        const item = confirm.take(userKey, code);
        if (item) {
          logger.info?.(`[im-onebot] 执行确认操作 ${item.name}`);
          const result = await runConfirmed(item, pcTools, android);
          await sendText(replyTarget, result);
          return;
        }
        await sendText(replyTarget, '确认码不对。');
        return;
      }
    }

    // 广告/分享卡片：只有卡片、没有任何真实文字，就不进 agent。
    // 这类消息渲染出来只有「[卡片消息]」几个字，模型看了只能瞎猜，
    // 结果是一本正经地回复广告——白烧一次上下文。
    // 群里被 @ 的情况不算：那是真在跟她说，卡片只是附带。
    if (parsed.cardOnly && !atSelf) {
      trace(`卡片消息（无正文），跳过不进 agent：${scope}:${peerId}`);
      // 只记流水，不当成对话，也不建会话
      chatlog.push({ scope, peerId, who: senderNameOf(event), text: '[卡片消息]' });
      return;
    }

    const built = await buildBody(event, { selfId, peerId, isGroup, atSelf, parsed });
    if (!built) return;
    const { body, imagePaths } = built;

    logger.info?.(`[im-onebot] ← ${scope}:${peerId} ${senderNameOf(event)}: ${body.slice(0, 100)}`);

    let record;
    try {
      record = await manager.getOrCreate(scope, peerId, String(event.user_id), replyTarget);
    } catch (err) {
      logError('建会话失败', err);
      // 给用户一个明确的失败提示，而不是静默什么都不发。
      // 之前"静默"的观感就是"机器人不回话"，很难判断是插件挂了还是模型挂了。
      try {
        const reason = String(err?.message || err || '').slice(0, 80);
        await sendText(replyTarget, `（我这边起不来会话：${reason}）`);
      } catch {
        // 连提示都发不出去，只能靠 error.log
      }
      return;
    }

    manager.noteMessage(record, parsed.text);
    // 这条也进聊天流水，给自主学习当素材
    chatlog.push({ scope, peerId, who: senderNameOf(event), text: parsed.text });
    // 每聊一句熟悉度 +1（决定她说话的分寸），攒够一批再落盘
    memory.bump(record.sessionKey);
    if ((memory.stats(record.sessionKey).count ?? 0) % 10 === 0) memory.save();
    if (isGroup && atSelf) history.clear(selfId, peerId);
    trace(`会话就绪 sessionId=${record.sessionId} created=${record.created}`);

    try {
      const llm = await import('@deepseek-ai/dsh-llm');
      // 图片要作为真正的 image block 进消息，否则 DSH 界面只显示文件名、
      // 模型也看不到图。文字放最前面，图片跟在后面。
      const textOnly = { type: 'text', text: body };
      let content = [textOnly];

      if (imagePaths.length > 0) {
        const imgBlocks = await toImageBlocks(imagePaths);
        if (imgBlocks.length > 0) {
          content = [textOnly, ...imgBlocks];
          trace(`附带 ${imgBlocks.length} 张图片块`);
        } else {
          // 入库失败时把路径写进文本，至少模型能调 describe_image 兜底
          content = [
            {
              type: 'text',
              text: `${body}\n[图片本地路径]\n${imagePaths.join('\n')}`,
            },
          ];
        }
      }

      // 带图片的消息可能因为部署的图片策略被拒（尺寸/格式/大小上限）。
      // 一旦被拒就退回纯文本，不能因为一张图把整条消息丢了。
      let message;
      try {
        message = llm.createUserMessage({ content, source: { kind: 'user' } });
      } catch (err) {
        trace(`图片块被拒，退回纯文本: ${err?.message || err}`);
        message = llm.createUserMessage({
          content: [
            {
              type: 'text',
              text: imagePaths.length > 0
                ? `${body}\n[图片本地路径]\n${imagePaths.join('\n')}`
                : body,
            },
          ],
          source: { kind: 'user' },
        });
      }

      record.agent.followup(message);
      // 记住这条消息，万一这轮失败（DSH 间歇性 clone bug）能自动重发
      lastMessage.set(record.sessionKey, { message, replyTarget, retried: 0 });
      trace('已投递给 agent');
    } catch (err) {
      logError('followup 失败', err);
      try {
        await sendText(replyTarget, '（刚才那条没送进去，等下再试？）');
      } catch {
        // ignore
      }
      return;
    }

    try {
      await record.agent.whenIdle?.();
      trace('本轮结束');
    } catch (err) {
      // 本轮出错时 whenIdle 会 reject，这是正常的错误传播，
      // 真正的错误已经由 turn/end 事件报给用户了，这里只记下来
      logError('本轮运行失败（whenIdle）', err);
    }
  }

  function allowed(scope, peerId) {
    const a = config.access ?? {};
    if (scope === 'c2c') {
      const mode = a.c2cMode ?? 'open';
      if (mode === 'disabled') return false;
      if (mode === 'allowlist' && !(a.c2cAllow ?? []).includes(peerId)) return false;
      return true;
    }
    const mode = a.groupMode ?? 'open';
    if (mode === 'disabled') return false;
    if (mode === 'allowlist' && !(a.groupAllow ?? []).includes(peerId)) return false;
    return true;
  }

  async function buildBody(event, { selfId, peerId, isGroup, atSelf, parsed }) {
    const imagePaths = [];
    if (parsed.images.length > 0 && config.vision?.download !== false) {
      const mediaDir = path.join(dataDir, 'media');
      const maxFiles = Number(config.vision?.maxFiles ?? 20);
      for (const img of parsed.images.slice(0, config.vision?.maxImages ?? 3)) {
        const r = await downloadImage(img.url, {
          mediaDir,
          maxBytes: (config.vision?.maxMB ?? 10) * 1024 * 1024,
          // 定量清理：下完这张后如果超过 maxFiles 张，就删最老的
          maxFiles,
        });
        if (r.ok && r.path) imagePaths.push(r.path);
        else logger.warn?.(`[im-onebot] 图片下载失败: ${r.error}`);
      }
    }

    const lines = [];
    if (isGroup && atSelf) {
      const hist = history.take(selfId, peerId);
      if (hist.length > 0) {
        lines.push('[群聊最近的发言]');
        for (const h of hist) lines.push(`[${h.name}] ${h.content}`);
        lines.push('');
        lines.push('[当前消息]');
      }
    }

    const name = senderNameOf(event);
    if (isGroup) {
      lines.push(`[${name}(${event.user_id})] ${parsed.text}${atSelf ? ' [@你]' : ''}`.trim());
    } else {
      lines.push(parsed.text || '[空消息]');
    }

    if (imagePaths.length > 0) {
      lines.push(`[对方发来 ${imagePaths.length} 张图片]`);
    }

    const body = lines.join('\n').trim();
    return body ? { body, imagePaths } : null;
  }

  /**
   * 把本地图片文件变成 DSH 的 image content block。
   *
   * DSH 的图片块长这样：{ type: 'image', attachment: <durable ref> }
   * 引用由 attachments 服务的 saveImages 产出（输入是 base64 + mediaType）。
   * 拿不到 attachments 服务时返回空数组，调用方退回纯文本。
   */
  async function toImageBlocks(imagePaths) {
    if (!imagePaths || imagePaths.length === 0) return [];

    // DSH 里附件服务叫 attachments（dsh-attachment-local 提供）。
    // 不同版本可能挂在不同名字下，按可能性依次试。
    let attachments;
    for (const name of ['attachments', 'attachment', 'attachmentStore']) {
      try {
        const got = ctx.get(name);
        if (got?.saveImages) {
          attachments = got;
          trace(`附件服务: ${name}`);
          break;
        }
      } catch {
        // 这个名字没有，试下一个
      }
    }
    if (!attachments) {
      trace('attachments 服务不可用，图片只能以路径形式给出');
      return [];
    }

    const blocks = [];
    for (const file of imagePaths) {
      try {
        const buf = fs.readFileSync(file);
        const mediaType = sniffImageMime(buf);
        if (!mediaType) {
          trace(`图片格式不支持，跳过 ${path.basename(file)}`);
          continue;
        }

        // 关键：saveImages 收的是【已解码的字节】(Uint8Array)，
        // 不是 base64 字符串。传字符串会被当成裸字节送进 sharp，
        // 报 "Unsupported or malformed image data"。
        // （admitEncodedImages 那层才负责 base64 → bytes 的解码。）
        const input = {
          data: new Uint8Array(buf),
          mediaType,
          name: path.basename(file),
        };

        let refs;
        try {
          refs = await attachments.saveImages([input]);
        } catch (err) {
          // 万一这个版本收 base64，退回字符串形态再试一次
          const msg = String(err?.message || err);
          if (/malformed|unsupported/i.test(msg)) {
            trace(`saveImages 拒绝字节形态，改用 base64 重试: ${msg}`);
            refs = await attachments.saveImages([
              { data: buf.toString('base64'), mediaType, name: path.basename(file) },
            ]);
          } else {
            throw err;
          }
        }

        const ref = Array.isArray(refs) ? refs[0] : refs;
        if (!ref) continue;
        blocks.push({ type: 'image', attachment: ref });
        trace(`图片已入库 ${path.basename(file)} (${Math.round(buf.length / 1024)}KB)`);
      } catch (err) {
        // 单张失败不影响其他张
        logger.warn?.(`[im-onebot] 图片入库失败 ${path.basename(file)}: ${err?.message || err}`);
        trace(`图片入库失败 ${path.basename(file)}: ${err?.message || err}`);
      }
    }
    return blocks;
  }

  return { handleInbound };
}
