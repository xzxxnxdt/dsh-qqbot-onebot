// 表情包 / 唱歌 / 识图 这三个工具（依赖 ctx.get('tools') 那个服务）。
//
// 从 index.js 里抽出来的；行为没变。
//
//   describe_image  → 看图片，identify=true 时联网查人物
//   send_sticker    → 随机挑一张表情包发出去
//   sing_song       → 从曲库截一段原曲发成语音条

import fs from 'node:fs';
import path from 'node:path';
import { describeImage, extractSearchTerms } from '../tools/vision.js';

export async function registerExtraTools({
  toolsService,
  ctx,
  config,
  manager,
  stickers,
  songs,
  logger,
  trace,
  sendImage,
  sendVoice,
}) {
  if (!toolsService?.register) return;

  const textOut = {
    schema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
  };

  // ── 识图 ──
  // 对方发来的图片会下载到 data/media/，body 里给出本地路径。
  // 模型想知道图里是什么时调这个工具。
  //
  // 两种模式：
  //   普通识图      → 只描述画面（主体/人物/场景/文字/风格）
  //   identify=true → 额外认出人物/角色名，再联网查一下这是谁
  if (config.vision?.enabled !== false) {
    try {
      toolsService.register({
        name: 'describe_image',
        description:
          '看一张图片的内容。当用户发了图片、而你想知道画面里是什么时调用。' +
          'path 传图片的本地路径（消息里给出的那种）。会返回主体、人物、场景、文字、风格。\n' +
          'identify 传 true 时会额外联网查图里的人物/角色是谁——' +
          '当用户明确问「这是谁」「这什么角色」「哪个作品里的」时用它；' +
          '只是想知道图里是什么内容就传 false（默认）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '图片的本地绝对路径' },
            identify: {
              type: 'boolean',
              description: '是否联网查图里的人物/角色身份，默认 false',
            },
          },
          required: ['path'],
        },
        output: textOut,
        async execute(args) {
          const file = String(args?.path || '').trim();
          if (!file) return { text: '没给图片路径。' };
          if (!fs.existsSync(file)) return { text: `找不到这张图：${file}` };

          const wantIdentify = args?.identify === true;

          // 视觉端点：优先用配置里显式写的（baseUrl+apiKey+model），
          // 没写全才去探测宿主的 llm 服务（拿不到 key 时探测会失败）。
          const vc = config.vision ?? {};
          let route;
          if (vc.baseUrl && vc.apiKey && vc.model) {
            route = { baseUrl: vc.baseUrl, apiKey: vc.apiKey, model: vc.model };
          } else {
            route = await manager.resolveRouteForVision();
          }
          if (!route) return { text: '现在没有可用的视觉模型（没配 vision.baseUrl/apiKey/model，宿主也探测不到）。' };

          if (wantIdentify) {
            logger.info?.('[im-onebot] 识图 identify=true，联网查人物');
          }

          const desc = await describeImage(file, {
            baseUrl: route.baseUrl,
            apiKey: route.apiKey,
            model: route.model,
            maxTokens: config.vision?.maxTokens ?? 320,
            identify: wantIdentify,
            logger,
          });
          if (!desc) return { text: '这张图我看不出来。' };

          if (!wantIdentify) return { text: desc };

          // 要认人：从分析结果里取搜索词，再去网上查
          const terms = extractSearchTerms(desc);
          if (terms.length === 0) {
            return { text: `${desc}\n\n（图里没认出具名的人物，没法进一步查。）` };
          }

          const found = await searchForIdentity(terms);
          return { text: `${desc}\n\n【网上查到的】\n${found}` };
        },
      });
      logger.info?.('[im-onebot] 识图工具已注册');
    } catch (err) {
      logger.warn?.(`[im-onebot] 识图工具注册失败: ${err?.message || err}`);
    }
  }

  /**
   * 拿识图得到的关键词去网上查「这是谁」。
   *
   * 走宿主自己的 web 服务（ctx.web.search），不依赖外部搜索桥。
   * 拿不到服务就明说，别编内容。
   */
  async function searchForIdentity(terms) {
    let web;
    try {
      web = ctx.get('web');
    } catch {
      web = undefined;
    }
    if (!web?.search) {
      trace('web 服务不可用，跳过联网查人物');
      return '（这台机器上没开联网搜索，查不了。）';
    }

    const lines = [];
    for (const term of terms.slice(0, 2)) {
      try {
        const res = await web.search({ query: term, maxResults: 3 });
        const sources = Array.isArray(res?.sources) ? res.sources : [];
        if (sources.length === 0) {
          lines.push(`· ${term}：没搜到`);
          continue;
        }
        lines.push(`· ${term}：`);
        for (const s of sources.slice(0, 2)) {
          const title = String(s.title || '').trim();
          const snippet = String(s.snippet || '').trim().slice(0, 160);
          if (title) lines.push(`  - ${title}`);
          if (snippet) lines.push(`    ${snippet}`);
        }
        trace(`搜到 ${term} ${sources.length} 条`);
      } catch (err) {
        lines.push(`· ${term}：搜索失败（${err?.message || err}）`);
        trace(`搜索失败 ${term}: ${err?.message || err}`);
      }
    }
    return lines.join('\n') || '（没搜到有用的）';
  }

  if (stickers.count > 0) {
    const top = stickers.topTags(8);
    const hint = top.length
      ? `mood 尽量从这些里挑：${top.map(([t, c]) => `${t}(${c})`).join('、')}。`
      : 'mood 用一个词描述情绪，比如 无语、笑死、得意。';
    try {
      toolsService.register({
        name: 'send_sticker',
        description:
          '发一张表情包。觉得好笑、无语、被夸、撒娇、想吐槽的时候都可以来一张。' +
          `${hint} 一次对话最多一张，别每条都发。`,
        parameters: {
          type: 'object',
          properties: {
            mood: { type: 'string', description: '一两个词描述当下情绪，用来挑图' },
          },
          required: ['mood'],
        },
        output: textOut,
        async execute(args, exec) {
          const file = stickers.pick(args?.mood);
          if (!file) return { text: '图库里没有合适的。' };
          const record = manager.findByAgent(exec?.agent);
          if (!record) return { text: `挑到一张，但不知道发给谁。` };
          await sendImage(record.replyTarget, file);
          return { text: '发了。' };
        },
      });
      logger.info?.(`[im-onebot] 表情包工具已注册（${stickers.count} 张）`);
    } catch (err) {
      logger.warn?.(`[im-onebot] 表情包工具注册失败: ${err?.message || err}`);
    }
  }

  if (songs.count > 0 && (await songs.available())) {
    const names = songs.names(12);
    try {
      toolsService.register({
        name: 'sing_song',
        description:
          '用户让你唱歌、点歌、哼一段的时候调用，会从曲库里截 15 秒原曲发成语音条。' +
          (names.length ? `曲库里有：${names.join('、')}。` : '') +
          'part 传「开头」「副歌」「高潮」或「随机」；用户没说歌名就随机挑一首。',
        parameters: {
          type: 'object',
          properties: {
            song: { type: 'string', description: '歌名，用户没说就留空' },
            part: { type: 'string', description: '开头 / 副歌 / 高潮 / 随机' },
          },
        },
        output: textOut,
        async execute(args, exec) {
          const song = songs.pick(args?.song);
          if (!song) return { text: '曲库里没有能唱的。' };
          const cut = await songs.cut(song, args?.part);
          if (!cut) return { text: '截不出来，可能这首歌有问题。' };
          const record = manager.findByAgent(exec?.agent);
          if (!record) return { text: '截好了，但不知道发给谁。' };
          await sendVoice(record.replyTarget, cut);
          return { text: `唱了《${path.basename(song, path.extname(song))}》。` };
        },
      });
      logger.info?.(`[im-onebot] 唱歌工具已注册（${songs.count} 首）`);
    } catch (err) {
      logger.warn?.(`[im-onebot] 唱歌工具注册失败: ${err?.message || err}`);
    }
  }
}
