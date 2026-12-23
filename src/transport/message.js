// OneBot v11 消息段解析：把 OneBot 实现推来的 message 数组，还原成
// 「AI 该看到的纯文本」+「要不要触发」+「回复目标」。
//
// OneBot 消息段形态（数组形式）：
//   { type: 'text',  data: { text: '你好' } }
//   { type: 'at',    data: { qq: '10000001' } }
//   { type: 'image', data: { file: 'xxx.image', url: 'https://...' } }
//   { type: 'reply', data: { id: '123456' } }
//   { type: 'face',  data: { id: '14' } }
//
// 群聊里 @ 是触发信号，私聊不需要触发条件（每条都算）。

/** 消息段数组 → 纯文本 + 结构化信息 */
export function parseMessageSegments(segments, { selfId } = {}) {
  const parts = [];
  const images = [];
  const atSelf = [];
  let replyId = null;
  let hasText = false;
  // 卡片类消息（json/xml）单独标记。广告、分享、小程序都是这类，
  // 它们会渲染成「[卡片消息]」这种没有信息量的文本，喂给模型纯属浪费 token。
  let hasCard = false;
  // 只有卡片、没有任何真实文字：这类消息模型看了也说不出一句有用的话，
  // 调用方可以直接丢掉，不必进 agent。
  let cardOnly = false;

  const segs = Array.isArray(segments) ? segments : [];
  for (const seg of segs) {
    if (!seg || typeof seg !== 'object') continue;
    const type = seg.type;
    const data = seg.data ?? {};

    switch (type) {
      case 'text': {
        const text = String(data.text ?? '');
        if (text) {
          // CQ 码里的 &#91; 这类转义在数组形式下已解开，这里只做 trim
          if (text.trim()) hasText = true;
          parts.push(text);
        }
        break;
      }
      case 'at': {
        const qq = String(data.qq ?? '');
        if (qq) atSelf.push(qq);
        // 文本里保留 @ 标记，让模型知道被点了名；@全体 也保留
        if (qq === 'all') {
          parts.push('[@全体成员]');
        } else if (!selfId || qq === String(selfId)) {
          // @ 机器人自己：模型需要知道「这是在叫我」
          parts.push('[@你]');
        } else {
          parts.push(`[@${qq}]`);
        }
        break;
      }
      case 'image': {
        const url = String(data.url ?? '');
        const file = String(data.file ?? '');
        images.push({ url, file, summary: String(data.summary ?? '') });
        parts.push('[图片]');
        break;
      }
      case 'face': {
        // 小黄脸表情：对模型无意义，跳过但保留一个占位提示
        break;
      }
      case 'reply': {
        replyId = data.id ? String(data.id) : null;
        break;
      }
      case 'forward': {
        parts.push('[合并转发消息]');
        break;
      }
      case 'record': {
        parts.push('[语音]');
        break;
      }
      case 'video': {
        parts.push('[视频]');
        break;
      }
      case 'file': {
        parts.push(`[文件 ${String(data.name ?? data.file ?? '')}]`);
        break;
      }
      case 'json':
      case 'xml': {
        hasCard = true;
        // 不把 [卡片消息] 塞进 parts：它只是占位符，对模型没意义，
        // 还会让它误以为「对方发了个包裹让我拆」，结果一本正经地回复广告。
        break;
      }
      case 'poke': {
        parts.push('[戳一戳]');
        break;
      }
      default: {
        // 未知段类型：不吞掉，留个占位符便于排查
        if (type) parts.push(`[${type}]`);
        break;
      }
    }
  }

  // 只有卡片、没有别的内容，就是纯广告/分享类，不必打扰模型。
  //
  // 什么算「有内容」：真实文字、图片、语音、以及 @你。前面三类模型能理解，
  // @你 说明这是冲着机器人来的——哪怕只贴了个卡片，也该正常处理。
  // 什么不算：[@全体成员]（群发广告常带），以及 parts 里的空串。
  const meaningful = parts.filter(
    (p) => p && p !== '[@全体成员]',
  ).length;
  cardOnly = hasCard && !hasText && images.length === 0 && meaningful === 0;

  return {
    text: parts.join('').trim(),
    images,
    atSelf,
    replyId,
    hasText,
    hasCard,
    cardOnly,
  };
}

/**
 * 判断这条消息是否该交给 agent。
 *
 * - 私聊：默认每条都处理（除非 access.c2cMode 限制）
 * - 群聊：默认要求 @机器人（requireMention=true）
 */
export function shouldHandle(event, { selfId, requireMention }) {
  const messageType = event.message_type;
  if (messageType === 'private') return true;
  if (messageType !== 'group') return false;

  if (!requireMention) return true;

  const parsed = parseMessageSegments(event.message, { selfId });
  // @ 了机器人自己（或 @全体，部分 OneBot 实现会把它算进来）
  return parsed.atSelf.some((qq) => qq === String(selfId));
}

/**
 * 从事件里取出回复目标。
 *
 * 私聊：targetId = user_id
 * 群聊：targetId = group_id
 */
export function replyTargetOf(event) {
  if (event.message_type === 'group') {
    return {
      scope: 'group',
      targetId: String(event.group_id ?? ''),
      msgId: event.message_id != null ? String(event.message_id) : null,
    };
  }
  return {
    scope: 'c2c',
    targetId: String(event.user_id ?? ''),
    msgId: event.message_id != null ? String(event.message_id) : null,
  };
}

/** 发送者展示名：优先群名片/昵称，兜底 QQ 号 */
export function senderNameOf(event) {
  const sender = event.sender ?? {};
  return (
    sender.card ||
    sender.nickname ||
    String(event.user_id ?? '')
  );
}
