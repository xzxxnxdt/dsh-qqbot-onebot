// 把原 bot 的 9 个助理工具注册成 DSH 原生工具。
//
// DSH 的工具契约（照官方 @tencent-connect/dsh-qqbot 的写法）：
//   tools.register({
//     name, description,
//     parameters: <JSON Schema>,
//     output: { schema, render(args, value) -> content blocks },
//     async execute(args, exec) { ... return <符合 output.schema 的值> }
//   })
//
// exec.agent 能拿到当前 agent 实例，用来反查这个会话属于哪个 QQ peer
// ——这样工具不需要模型手动传「发给谁」。
//
// 权限边界与原 bot 一致：
//   - 只有 OWNER（主人 QQ）能用到助理工具
//   - power / control / admin 需要确认码

import { DANGEROUS, pcToolDefs } from './pc-tools.js';
import { renderUiList, KEYS as ANDROID_KEYS } from './android.js';

/** 工具结果统一包成 DSH 的 content block */
const textOutput = {
  schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
};

function makeDef(name, description, parameters, run) {
  return {
    name,
    description,
    parameters,
    output: textOutput,
    async execute(args, exec) {
      const text = await run(args ?? {}, exec);
      return { text: String(text ?? '') };
    },
  };
}

/**
 * 「现在」的可读描述，给提示词和 now 工具共用。
 *
 * 人说话不会讲「2026-12-14T00:56:19+08:00」，所以这里刻意换成口语：
 * 「现在」比精确到秒更容易让她判断「该不该催人睡觉」。
 * 但工具调用要能算差值，所以末尾补一条机器可读的完整时间。
 *
 * @param {Date} [d]
 * @param {object} [opts]
 * @param {boolean} [opts.withRaw] 是否附机器可读的 ISO 串（工具用）
 */
export function formatNow(d = new Date(), { withRaw = false } = {}) {
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
  const hour = d.getHours();

  // 时段判断按中文习惯分，跟人脑里的"早上/上午/中午/下午/傍晚/晚上/深夜"对齐
  let period;
  if (hour < 5) period = '凌晨';
  else if (hour < 8) period = '早上';
  else if (hour < 11) period = '上午';
  else if (hour < 13) period = '中午';
  else if (hour < 17) period = '下午';
  else if (hour < 19) period = '傍晚';
  else if (hour < 23) period = '晚上';
  else period = '深夜';

  const y = d.getFullYear();
  const mo = d.getMonth() + 1;
  const day = d.getDate();
  const w = WEEK[d.getDay()];
  const hh = String(hour).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');

  const human = `${y}年${mo}月${day}日 星期${w} ${period}${hh}:${mi}`;
  if (!withRaw) return human;

  // 本地时间 + 时区偏移，算「过了多久」时不会被 UTC 带偏
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const oh = String(Math.floor(Math.abs(off) / 60)).padStart(2, '0');
  const om = String(Math.abs(off) % 60).padStart(2, '0');
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}` +
    `T${hh}:${mi}:${String(d.getSeconds()).padStart(2, '0')}${sign}${oh}:${om}`;

  return `${human}\n（${iso}）`;
}

/**
 * 注册全部 9 个工具。
 *
 * @param {object} deps
 * @param {object} deps.ctx cordis 上下文
 * @param {object} deps.tools pc 工具实现（makePcTools 的返回值）
 * @param {object} deps.memo memo 存储
 * @param {object} deps.reminders 提醒存储
 * @param {ConfirmStore} deps.confirm 确认码存储
 * @param {object} deps.manager SessionManager（用于 exec.agent → peer）
 * @param {object} deps.config
 * @param {object} deps.logger
 * @param {(userId: string) => boolean} deps.isOwner 主人判定
 * @param {(agent: any) => string|null} deps.sessionKeyOf 从 agent 拿 sessionKey
 * @param {(agent: any) => string|null} deps.senderIdOf 从 agent 拿发送者 QQ 号
 * @param {import('./learning.js').Learning} [deps.learning] 自主学习存储
 * @param {import('./usage.js').Usage} [deps.usage] token 用量统计
 * @param {import('./android.js').AndroidBridge} [deps.android] 安卓控制桥（没接就是不注册这套工具）
 * @param {(target: any, file: string) => Promise<void>} [deps.sendImage] 发图到 QQ
 */
export function registerAssistantTools(deps) {
  const { ctx, tools, memo, reminders, confirm, manager, config, logger, isOwner, sessionKeyOf, senderIdOf, learning, android, sendImage, usage, memory } = deps;

  logger?.info?.('[im-onebot] 开始注册助理工具');

  const toolsService = ctx.get('tools');
  if (!toolsService?.register) {
    // 说清楚到底缺什么，别只说"不可用"
    const kind = toolsService === undefined ? 'undefined' : typeof toolsService;
    const keys = toolsService && typeof toolsService === 'object'
      ? Object.getOwnPropertyNames(Object.getPrototypeOf(toolsService) ?? {}).join(',')
      : '';
    logger?.error?.(
      `[im-onebot] tools 服务不可用（${kind}）注册失败` + (keys ? `，原型上有: ${keys}` : ''),
    );
    return { count: 0 };
  }

  let count = 0;
  const reg = (def) => {
    try {
      toolsService.register(def);
      count += 1;
    } catch (err) {
      logger?.error?.(`[im-onebot] 注册工具 ${def.name} 失败: ${err?.message || err}`);
    }
  };

  // 把助理工具的执行包一层主人校验。
  //
  // 规则分两种执行环境：
  //   1. 来自 QQ 的会话：exec.agent 能反查出是谁发的消息。
  //      这时候必须是主人，非主人即使模型误调也拿不到结果。
  //   2. 不是 QQ 会话（DSH GUI 里自己开的对话、子 agent 等）：
  //      senderIdOf 返回 null。这种场景没有"别人"——能操作这个界面的人
  //      就是坐在电脑前的人，本来就有整台机器的权限，没必要也不该拦。
  //      之前这里一律拒绝，导致 GUI 里开个对话想让她看手机都说"只有主人能用"。
  function gate(fn) {
    return async (args, exec) => {
      const uid = senderIdOf(exec?.agent);
      // 非 QQ 来源（uid 为空）→ 本地对话，放行
      if (!uid) return fn(args, exec);
      // QQ 来源 → 必须是主人
      if (!isOwner(uid)) return '这个只有主人能用。';
      return fn(args, exec);
    };
  }

  // ── memo ──
  reg(
    makeDef(
      'memo',
      '主人的记事本 / 待办清单。add 记一条，list 看还有什么没做，done 划掉，remove 删。',
      {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'list', 'done', 'remove'] },
          text: { type: 'string', description: 'add 时写内容' },
          id: { type: 'integer', description: 'done / remove 时的编号' },
        },
        required: ['action'],
      },
      gate((args) => memo(args.action, args)),
    ),
  );

  // ── remind ──
  reg(
    makeDef(
      'remind',
      '定时提醒主人。when 用「20:30」「明天 8:00」「2026-10-26 09:00」「10分钟后」这种写法，' +
        '不要用中文数字、不要用「一会儿」。repeat 是重复规则。',
      {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'list', 'remove'] },
          when: { type: 'string', description: '什么时候，如「明天 08:00」「30分钟后」' },
          text: { type: 'string', description: '提醒什么事' },
          repeat: { type: 'string', enum: ['none', 'daily', 'weekdays', 'weekly'] },
          id: { type: 'integer', description: 'remove 时的编号' },
        },
        required: ['action'],
      },
      gate((args) => {
        const act = String(args.action || 'list').toLowerCase();
        if (act === 'add') return reminders.add(args);
        if (act === 'list') return reminders.list();
        if (act === 'remove') return reminders.remove(args);
        return 'action 只能是 add / list / remove。';
      }),
    ),
  );

  // ── now ──
  //
  // 系统提示词里已经带了一份"现在几点"，但那是**每轮开始时**的快照。
  // 一个会话挂几个小时之后，那份时间就过期了，她会拿着早上八点的时间
  // 跟你聊到下午。所以除了提示词里那份，还得有个能现查的。
  //
  // 不用 gate：问时间对谁都是无害的，非主人问当然也该答。
  reg(
    makeDef(
      'now',
      '查当前日期和时间。你不确定现在几点、今天几号、星期几的时候就用它，' +
        '别猜。问「今天周几」「现在几点」「还有多久到周末」这类问题前先查一次。',
      { type: 'object', properties: {} },
      () => formatNow(new Date(), { withRaw: true }),
    ),
  );

  // ── system_info ──
  const defs = pcToolDefs();
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));

  reg(
    makeDef(
      'system_info',
      byName.system_info.description,
      byName.system_info.parameters,
      gate(() => tools.systemInfo()),
    ),
  );

  // ── screenshot ──
  reg(
    makeDef(
      'screenshot',
      byName.screenshot.description,
      byName.screenshot.parameters,
      gate(async (_args, exec) => {
        const r = await tools.screenshot();
        if (!r.ok) return r.text;
        // 截图要真的把图发出去，不能只返回文字
        const record = manager.findByAgent?.(exec?.agent);
        if (record) {
          try {
            await deps.sendImage(record.replyTarget, r.file);
            return r.text;
          } catch (err) {
            return `截好了但没发出去：${err?.message || err}`;
          }
        }
        return `${r.text}（路径 ${r.file}）`;
      }),
    ),
  );

  // ── media ──
  reg(
    makeDef('media', byName.media.description, byName.media.parameters, gate((args) => tools.media(args.action))),
  );

  // ── open_app ──
  reg(
    makeDef(
      'open_app',
      byName.open_app.description,
      byName.open_app.parameters,
      gate((args) => tools.openApp(args.target)),
    ),
  );

  // ── power（QQ 里要确认码；GUI 对话直接执行） ──
  // 确认码靠"用户回一条『确认 1234』"驱动，那是 QQ 消息流里的逻辑。
  // GUI 对话没有这个入口，所以拿到 sk=null 时不要拦，直接做——
  // 之前是回一句「这个我办不了」，等于在 GUI 里永远用不了电源控制。
  reg(
    makeDef(
      'power',
      byName.power.description,
      byName.power.parameters,
      gate(async (args, exec) => {
        const sk = sessionKeyOf(exec?.agent);
        if (!sk || config.confirmDangerous === false) {
          return tools.power(args.action, args.delay);
        }
        const desc = DANGEROUS.power(args);
        return confirm.create(sk, 'power', args, desc);
      }),
    ),
  );

  // ── control（pos 不需要确认；QQ 里其余要确认，GUI 直接执行） ──
  reg(
    makeDef(
      'control',
      byName.control.description,
      byName.control.parameters,
      gate(async (args, exec) => {
        if (args.action === 'pos') return tools.control(args);
        const sk = sessionKeyOf(exec?.agent);
        if (!sk || config.confirmDangerous === false) return tools.control(args);
        const desc = DANGEROUS.control(args);
        return confirm.create(sk, 'control', args, desc);
      }),
    ),
  );

  // ── admin（QQ 里要确认码；GUI 对话直接执行） ──
  reg(
    makeDef(
      'admin',
      byName.admin.description,
      byName.admin.parameters,
      gate(async (args, exec) => {
        const sk = sessionKeyOf(exec?.agent);
        if (!sk || config.confirmDangerous === false) return tools.admin(args.command);
        const desc = DANGEROUS.admin(args);
        return confirm.create(sk, 'admin', args, desc);
      }),
    ),
  );

  // ── remember / recall / forget_memory：三层记忆 ──
  //
  // 记忆的注入分三层（见 memory.js 顶部注释）：
  //   身份卡 + 目录 永远在提示词里；全文只有调 recall 才出来。
  //
  // 这三个工具都不 gate。原因：
  //   - 记东西和查东西本身无害，谁跟她说都该能记
  //   - 记忆按 session 隔离，A 记的东西 B 查不到，不怕串
  //   - 真正要拦的是「删」——但 forget_memory 也只在当前 session 内删，
  //     删错了就是删自己那份，不会影响别人
  if (memory) {
    reg(
      makeDef(
        'remember',
        '记住关于这个人的一件重要的事。**只有确实值得长期记住的才记**——' +
          '爱好、习惯、在意的人、怕的东西、正在经历的长期状况。' +
          '别记寒暄、别记一次性的话、别记你自己说的。' +
          'kind：pinned=他明确要你记住的（生日、纪念日、承诺），永远记着；' +
          'fact=长期稳定的（爱好、习惯、配置）；' +
          'event=有时效的（考试、生病、明天要干嘛），30天自动淡出。',
        {
          type: 'object',
          properties: {
            text: { type: 'string', description: '记住什么，一句话，第三人称写（「他喜欢…」）' },
            kind: { type: 'string', enum: ['pinned', 'fact', 'event'], description: '默认 fact' },
          },
          required: ['text'],
        },
        (args, exec) => {
          const sk = sessionKeyOf(exec?.agent);
          if (!sk) return '不知道在跟谁说话，这条先不记了。';
          const added = memory.addFact(sk, args.text, { kind: args.kind });
          if (!added) return '这个已经记过了。';
          const label = { pinned: '记住了（会一直记着）', fact: '记住了', event: '记住了（30天后淡出）' }[added.kind];
          return `${label}：${added.text}`;
        },
      ),
    );

    reg(
      makeDef(
        'recall',
        '翻记忆，查这个人的具体信息。' +
          '提示词里的【你记得他聊过】只有话题标签，**没有任何细节**——' +
          '比如你看到「原神」，但不知道装在哪、玩到哪。' +
          '凡是需要说出具体内容（游戏名、配置、生日、他喜欢什么）**都必须先查这个**。' +
          '查不到就是不知道，别编。',
        {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '查什么，比如「原神」「生日」「电脑」。留空=把记得的都列出来' },
          },
        },
        (args, exec) => {
          const sk = sessionKeyOf(exec?.agent);
          if (!sk) return '不知道在跟谁说话，查不了。';
          const hits = memory.recall(sk, args.keyword);
          if (hits.length === 0) {
            return args.keyword
              ? `没查到「${args.keyword}」。那就是不记得，别编。`
              : '还没记住什么。';
          }
          const lines = hits.map((h) => `- ${h.text}（${h.when}）`).join('\n');
          return `查到 ${hits.length} 条：\n${lines}`;
        },
      ),
    );

    reg(
      makeDef(
        'forget_memory',
        '忘掉一条记错的事。用户说「你记错了」「别记这个」时用。',
        {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要忘掉的内容，写一部分就能匹配上' },
          },
          required: ['text'],
        },
        (args, exec) => {
          const sk = sessionKeyOf(exec?.agent);
          if (!sk) return '不知道在跟谁说话。';
          const n = memory.forget(sk, args.text);
          return n ? `忘了 ${n} 条。` : '没找到这个。';
        },
      ),
    );
  }

  // ── qq_learn / qq_forget：自主学习 ──
  // 不做主人校验——她要学的就是别人的说法，锁给主人就没意义了。
  // 只有「忘掉」要主人开口，免得谁都能来清她脑子。
  // 单条长度在 Learning 里已经封顶，写不进长文。
  if (learning) {
    reg(
      makeDef(
        'qq_learn',
        '学到一个新的说法。遇到不认识的流行语/梗/缩写、谁的口头禅、别人好用的句式，就调这个记住，' +
          '下次说话能自然带上。kind：slang=梗/流行语，tone=口癖/语气，phrase=好用的说法，person=某人说话的习惯。',
        {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['slang', 'tone', 'phrase', 'person'] },
            item: { type: 'string', description: '学到的词或说法，照原样写（缩写/错字/口头禅都行）' },
            meaning: { type: 'string', description: '什么意思，拿不准就写「不太确定」' },
            example: { type: 'string', description: '原话里怎么用的' },
            from: { type: 'string', description: '从谁那儿学的（昵称或 QQ 号）' },
          },
          required: ['item'],
        },
        async (args) => {
          const added = learning.add({
            kind: args.kind,
            item: args.item,
            meaning: args.meaning,
            example: args.example,
            from: args.from,
          });
          if (!added) return '这个已经学过了。';
          return `记下了：${added.item}`;
        },
      ),
    );

    reg(
      makeDef(
        'qq_forget',
        '忘掉一条学过的东西（词记错了、过时了、不想再提了）。',
        {
          type: 'object',
          properties: {
            item: { type: 'string', description: '要忘掉的词或说法' },
          },
          required: ['item'],
        },
        gate((args) => {
          const n = learning.removeByText(args.item);
          return n ? '忘了。' : '没找到这个。';
        }),
      ),
    );
  }

  // ── android：安卓真机/模拟器 ──
  // 一个设计原则：模型只出「编号」，不出坐标。坐标换算在这里做。
  // 让模型直接猜像素是最容易翻车的一步（差几十像素就点歪），
  // 编号是 android_ui 已经算好的元素中心点，稳得多。
  if (android) {
    const uiText = (ui) => {
      const head = `这一页有 ${ui.elements.length} 个可交互元素（编号就是截图上标出来的数字）：`;
      return `${head}\n${renderUiList(ui)}\n\n原图 ${ui.screenFile}${ui.annotatedFile ? `\n带编号的图 ${ui.annotatedFile}` : ''}`;
    };

    reg(
      makeDef(
        'android_ui',
        '看手机屏幕：截图 + 列出这一页所有能点/能输入的元素，每个元素有编号。' +
          '之后用 android_tap 传编号就能点它，不用报坐标。界面变了要重新跑一次。' +
          '默认只返回编号列表，不往聊天里发图；真要让她看到画面才把 sendImage 设 true。',
        {
          type: 'object',
          properties: {
            sendImage: {
              type: 'boolean',
              description: '是否把带编号的截图发到聊天里，默认 false（免得刷屏）',
            },
          },
          additionalProperties: false,
        },
        gate(async (args, exec) => {
          const ui = await android.dumpUi();
          // 默认不发图：她看屏幕是家常便饭，每看一次就往 QQ 甩一张图会把聊天刷爆。
          // 需要主人真的看到截图时，模型自己把 sendImage 设 true。
          if (args.sendImage === true) {
            const record = manager.findByAgent?.(exec?.agent);
            if (record && ui.annotatedFile) {
              await sendImage(record.replyTarget, ui.annotatedFile).catch(() => {});
            }
          }
          return uiText(ui);
        }),
      ),
    );

    reg(
      makeDef(
        'android_screen',
        '只截一张手机屏幕（不列元素）。想看当前长什么样就用这个。' +
          '默认不把图发到聊天里；要发给她看才把 sendImage 设 true。',
        {
          type: 'object',
          properties: {
            sendImage: {
              type: 'boolean',
              description: '是否把截图发到聊天里，默认 false（免得刷屏）',
            },
          },
          additionalProperties: false,
        },
        gate(async (args, exec) => {
          const file = await android.screencap('look');
          if (args.sendImage === true) {
            const record = manager.findByAgent?.(exec?.agent);
            if (record) await sendImage(record.replyTarget, file).catch(() => {});
          }
          return `截图 ${file}`;
        }),
      ),
    );

    reg(
      makeDef(
        'android_tap',
        '点一下。优先填 n（android_ui 给的元素编号）；实在没有编号才填 x,y 坐标。',
        {
          type: 'object',
          properties: {
            n: { type: 'integer', description: '元素编号，来自 android_ui' },
            x: { type: 'integer', description: '横坐标（没编号时才用）' },
            y: { type: 'integer', description: '纵坐标（没编号时才用）' },
          },
          additionalProperties: false,
        },
        gate(async (args) => {
          if (args.n) {
            const el = await android.tapElement(args.n);
            return `点了 ${el.n} 号（${el.text || el.desc || el.cls.split('.').pop()}）`;
          }
          if (args.x == null || args.y == null) return '要给 n，或者给 x 和 y。';
          await android.tap(args.x, args.y);
          return `点了 (${args.x}, ${args.y})`;
        }),
      ),
    );

    reg(
      makeDef(
        'android_swipe',
        '滑动。填 dir 就行（up=往上看上面的内容 / down=往下翻）；要精确就填四个坐标。',
        {
          type: 'object',
          properties: {
            dir: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
            x1: { type: 'integer' },
            y1: { type: 'integer' },
            x2: { type: 'integer' },
            y2: { type: 'integer' },
            durationMs: { type: 'integer', description: '滑多快，默认 300' },
          },
          additionalProperties: false,
        },
        gate(async (args) => {
          if (args.dir) {
            const r = await android.swipeDir(args.dir, 0.6, args.durationMs);
            return `往 ${args.dir} 滑了一下（屏幕 ${r.size}）`;
          }
          if ([args.x1, args.y1, args.x2, args.y2].some((v) => v == null)) {
            return '填 dir，或者把 x1,y1,x2,y2 都填上。';
          }
          await android.swipe(args.x1, args.y1, args.x2, args.y2, args.durationMs);
          return '滑好了';
        }),
      ),
    );

    reg(
      makeDef(
        'android_text',
        '往输入框打字，中英文都行（中文要手机装了 ADBKeyboard，已经装好了）。' +
          '没点中输入框也不要紧，它会自己找一个点进去；' +
          '但页面有好几个框时，还是先 android_tap 点准那个再调这个。',
        {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要打的字' },
            autoFocus: {
              type: 'boolean',
              description: '没焦点时自动找输入框点进去，默认 true',
            },
          },
          required: ['text'],
          additionalProperties: false,
        },
        gate(async (args) => {
          const r = await android.inputText(args.text, { autoFocus: args.autoFocus !== false });
          if (!r.ok) return r.note || '没打进去。';
          const how = r.method === 'adbkeyboard' ? '（中文输入法）' : '';
          return `打了「${args.text}」${how}`;
        }),
      ),
    );

    reg(
      makeDef(
        'android_key',
        `按一个键。可用：${Object.keys(ANDROID_KEYS).join(' / ')}。`,
        {
          type: 'object',
          properties: { key: { type: 'string' } },
          required: ['key'],
          additionalProperties: false,
        },
        gate(async (args) => {
          const code = await android.key(args.key);
          return `按了 ${args.key}（${code}）`;
        }),
      ),
    );

    reg(
      makeDef(
        'android_apps',
        '管手机上的 App。list 搜已装应用（可给关键字），open 打开，stop 关掉。',
        {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'open', 'stop'] },
            query: { type: 'string', description: 'list 时的关键字，如 微信 / com.tencent' },
            package: { type: 'string', description: 'open / stop 时的包名' },
          },
          required: ['action'],
          additionalProperties: false,
        },
        gate(async (args) => {
          const act = String(args.action || '').toLowerCase();
          if (act === 'list') {
            const apps = await android.listApps(args.query);
            if (!apps.length) return `没找到${args.query ? `「${args.query}」` : ''}相关的应用。`;
            return `装了这些（${apps.length} 个）：\n${apps.slice(0, 40).join('\n')}`;
          }
          const pkg = String(args.package || '').trim();
          if (!pkg) return '要给包名。';
          const allow = config.android?.appAllow ?? [];
          if (Array.isArray(allow) && allow.length > 0 && !allow.includes(pkg)) {
            return `${pkg} 不在允许列表里。`;
          }
          if (act === 'open') {
            await android.openApp(pkg);
            return `打开了 ${pkg}`;
          }
          if (act === 'stop') {
            await android.stopApp(pkg);
            return `关掉了 ${pkg}`;
          }
          return 'action 只能是 list / open / stop。';
        }),
      ),
    );

    // 裸 shell 能干的事太多（删文件、改设置），走确认码
    reg(
      makeDef(
        'android_shell',
        '在手机上跑一条 adb shell 命令（逃生口，能不用就不用）。',
        {
          type: 'object',
          properties: { command: { type: 'string', description: '如 dumpsys battery' } },
          required: ['command'],
          additionalProperties: false,
        },
        gate(async (args, exec) => {
          const sk = sessionKeyOf(exec?.agent);
          const runShell = async () => {
            const r = await android.shell(String(args.command));
            return r.ok ? r.text.slice(0, 2000) || '（没输出）' : `失败：${r.err}`;
          };
          // 没有 QQ 会话（GUI 里自己开的对话）就直接跑。
          // 确认码的整套流程靠"用户回一条『确认 1234』"驱动，那是 QQ 消息处理
          // 里的逻辑；GUI 对话没有这个入口，生成确认码只会让模型一直重复
          // 申请、永远不执行。能在这个界面上点东西的人本来就有本机权限。
          if (!sk) return runShell();
          if (config.confirmDangerous === false) return runShell();
          return confirm.create(sk, 'android_shell', args, `在手机上跑：${args.command}`);
        }),
      ),
    );
  }

  // ── token_usage：花了多少 token ──
  // 不做主人校验：她自己也会好奇花了多少，别人问一句也无所谓。
  // 给出去的信息里没有敏感内容，就是几个数字。
  if (usage) {
    reg(
      makeDef(
        'token_usage',
        '查 token 用量。range 选 today（今天）/ week（最近 7 天）/ all（全部），默认 today。',
        {
          type: 'object',
          properties: {
            range: { type: 'string', enum: ['today', 'week', 'all'] },
            byDay: { type: 'boolean', description: '是否按天列出明细' },
          },
          additionalProperties: false,
        },
        async (args) => {
          const range = String(args.range || 'today').toLowerCase();
          const pick = range === 'week' ? usage.recent(7) : range === 'all' ? usage.all() : usage.today();
          const fmt = (n) => {
            const v = Number(n) || 0;
            if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
            if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
            return String(v);
          };
          const hit = pick.total > 0 ? Math.round((pick.cache / pick.total) * 100) : 0;
          const lines = [
            `${range === 'today' ? '今天' : range === 'week' ? '最近7天' : '全部'}：`,
            `  ${pick.calls} 轮对话`,
            `  总 token ${fmt(pick.total)}`,
            `  输入 ${fmt(pick.input)} / 输出 ${fmt(pick.output)}`,
            `  缓存命中 ${hit}%（省了 ${fmt(pick.cache)} token 的重复计费）`,
          ];
          if (args.byDay === true) {
            const days = usage.byDay(range === 'week' ? 7 : 30);
            if (days.length > 0) {
              lines.push('按天：');
              for (const d of days) {
                lines.push(`  ${d.date}  ${d.calls}轮  ${fmt(d.total)}`);
              }
            }
          }
          return lines.join('\n');
        },
      ),
    );
  }

  logger?.info?.(`[im-onebot] 助理工具已注册 ${count} 个`);
  return { count };
}

/**
 * 执行一个已确认的危险操作。
 * 由入站链路在识别到「确认 1234」时调用。
 *
 * @param {object} item   confirm.take 出来的 { name, args }
 * @param {object} tools  pc 工具实现
 * @param {import('./android.js').AndroidBridge} [android] 安卓桥
 */
export async function runConfirmed(item, tools, android) {
  const { name, args } = item;
  if (name === 'power') return tools.power(args.action, args.delay);
  if (name === 'control') return tools.control(args);
  if (name === 'admin') return tools.admin(args.command);
  if (name === 'android_shell') {
    if (!android) return '手机那套没接上。';
    const r = await android.shell(String(args.command));
    return r.ok ? (r.text.slice(0, 2000) || '（没输出）') : `失败：${r.err}`;
  }
  return '不认识这个操作。';
}

/** 从「确认 1234」里抠出码 */
export function matchConfirm(text) {
  const m = String(text || '').match(/确认\s*(\d{3,6})/);
  return m ? m[1] : null;
}
