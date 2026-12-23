// 消息段发送器：统一处理文字 / 图片 / 语音的发送。
//
// 一层很薄的封装，但把「发什么类型」的判断收在一处，
// 出站、工具、表情包、唱歌、TTS 都走它，避免各处重复拼消息段。

import { textSegment, imageSegment, recordSegment } from './media.js';

export class SegmentSender {
  #client;
  #logger;

  constructor({ client, logger }) {
    this.#client = client;
    this.#logger = logger;
  }

  #send(target, segments) {
    if (!target) throw new Error('缺少发送目标');
    if (target.scope === 'group') {
      return this.#client.sendGroupMsg(target.targetId, segments);
    }
    return this.#client.sendPrivateMsg(target.targetId, segments);
  }

  /** 发纯文字 */
  async text(target, text) {
    return this.#send(target, [textSegment(text)]);
  }

  /** 发图片（本地路径） */
  async image(target, filePath) {
    const seg = imageSegment(filePath);
    return this.#send(target, [seg]);
  }

  /** 发语音（本地路径） */
  async voice(target, filePath) {
    const seg = recordSegment(filePath);
    return this.#send(target, [seg]);
  }

  /** 混发：文字 + 媒体 */
  async mixed(target, { text, image, voice } = {}) {
    const segs = [];
    if (text) segs.push(textSegment(text));
    if (image) segs.push(imageSegment(image));
    if (voice) segs.push(recordSegment(voice));
    if (segs.length === 0) return null;
    return this.#send(target, segs);
  }
}
