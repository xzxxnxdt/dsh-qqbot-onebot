// 发一条回复：聊天流水 + TTS 语音 / 气泡文字 / 随机表情包。
//
// 从 index.js 里抽出来的；行为没变。

import { splitBubbles } from '../transport/bubbles.js';

export function createReplySender({ config, tts, stickers, chatlog, logger, sendText, sendImage, sendVoice }) {
  return async function deliverReply(target, text, record) {
    // 她自己说的话也进聊天流水——学口癖时得看得出「她平时怎么说」
    if (record?.peerId) {
      chatlog.push({
        scope: record.scope === 'group' ? 'group' : 'c2c',
        peerId: record.peerId,
        who: '她',
        text,
        self: true,
      });
    }

    // 1. 语音：按概率把短回复换成语音条
    const ttsChance = Number(config.tts?.chance ?? 0);
    if (tts.enabled && ttsChance > 0 && Math.random() < ttsChance) {
      const audio = await tts.synthesize(text).catch(() => null);
      if (audio) {
        try {
          await sendVoice(target, audio);
          return;
        } catch (err) {
          logger.warn?.(`[im-onebot] 语音发送失败，退回文字: ${err?.message || err}`);
        }
      }
    }

    // 2. 文字分段：按 QQ 气泡风格切成短消息（像真人连发），
    //    不是 4500 字才拆一条的 chunkText（那是防超长的硬切）。
    const bubbleLimit = Number(config.bubbleMaxChars ?? 90);
    const maxBubbles = Number(config.maxBubbles ?? 3);
    const bubbles = splitBubbles(text, bubbleLimit, maxBubbles);
    for (const bubble of bubbles) {
      await sendText(target, bubble);
    }

    // 3. 表情包：按概率附一张
    const stChance = Number(config.stickerAutoChance ?? 0);
    if (stickers.count > 0 && stChance > 0 && Math.random() < stChance) {
      try {
        const file = stickers.pick('');
        if (file) await sendImage(target, file);
      } catch (err) {
        logger.warn?.(`[im-onebot] 表情包发送失败: ${err?.message || err}`);
      }
    }
  }
}
