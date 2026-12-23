// 把模型回复切成像真人连发的 QQ 短消息。
//
// 对应旧版的 split_bubbles() + _split_long()。区别于 outbound.js 里
// 的 chunkText（那是 4500 字的硬切分段，只在防超长消息时用），
// 这里追求的是「像真人打字」的观感：按换行/标点切成短气泡、限制条数。
//
// 为什么必须分段：
//   QQ 聊天里没人发 500 字的大段。旧版的模型被要求用换行分条，
//   输出后由 split_bubbles 切成短消息。本插件如果不切，就变成
//   「把 DSH 里的长回答整段贴出来」，观感完全不像聊天。

/**
 * 一长句切成几段：优先断在标点上，实在没标点才硬切。
 * 稍微超一点（+6）就不切了，免得把「一百块」切成「一百」和「块」。
 */
export function splitLong(text, limit) {
  const s = String(text ?? '');
  if (s.length <= limit + 6) return [s];

  // 从 limit 往回找标点
  let cut = limit;
  for (let i = limit; i > Math.max(limit / 2, 1); i--) {
    if ('。！？!?；;…，,、 '.includes(s[i - 1])) {
      cut = i;
      break;
    }
  }
  const head = s.slice(0, cut).replace(/[，,、\s]+$/, '');
  const rest = s.slice(cut).replace(/^[，,、\s]+/, '');
  const parts = rest ? [head, ...splitLong(rest, limit)] : [head];

  // 尾巴只剩一两个字，并回上一段
  if (parts.length >= 2 && parts[parts.length - 1].length <= 3) {
    parts[parts.length - 2] += parts[parts.length - 1];
    parts.pop();
  }
  return parts;
}

/**
 * 把一段回复切成几条像真人连发的短消息。
 *
 * 模型被要求用换行表示「分条」，所以先按行拆；单行太长再按句子/逗号拆。
 * 条数超上限就把尾巴并进最后一条，别刷屏。
 *
 * @param {string} text - 模型的回复正文
 * @param {number} [limit=90] - 每条气泡大概多长（字）
 * @param {number} [maxBubbles=3] - 一次最多连发几条
 * @returns {string[]} 切好的气泡数组
 */
export function splitBubbles(text, limit = 90, maxBubbles = 3) {
  const s = String(text ?? '').trim();
  if (!s) return [];

  // 按行拆，去掉空行
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const bubbles = [];

  for (const line of lines) {
    if (line.length <= limit) {
      bubbles.push(line);
      continue;
    }
    // 长行：按标点切开，再攒成不超过 limit 的气泡
    const pieces = line
      .split(/(?<=[。！？!?；;…，,、])/u)
      .map((p) => p.trim())
      .filter(Boolean);
    let buf = '';
    for (const piece of pieces) {
      if (!buf) {
        buf = piece;
      } else if (buf.length + piece.length <= limit + 4) {
        buf += piece;
      } else {
        bubbles.push(buf);
        buf = piece;
      }
    }
    if (buf) bubbles.push(buf);
  }

  // 仍然超长的（整句没标点）硬切
  let out = bubbles.flatMap((b) => splitLong(b, limit));

  // 条数超上限：把尾巴并进最后一条，别刷屏
  if (out.length > maxBubbles) {
    out = [
      ...out.slice(0, maxBubbles - 1),
      out.slice(maxBubbles - 1).join(''),
    ];
  }

  // 合并后单条仍然过长 → 再切一次，允许比上限多一两条
  out = out.flatMap((b) => splitLong(b, limit));

  return out.filter(Boolean).slice(0, maxBubbles + 2);
}
