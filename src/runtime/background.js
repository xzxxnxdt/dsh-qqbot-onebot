// 后台循环：自主思考 / 自主活动 / 自主学习。
//
// 对应旧版 mind.py 的 loop()，另外加上真去干事的 activity 和学说话方式的 learning。
// 三个都靠定时器驱动，各自有安静时段、概率/冷却、每日上限，互相不占额度。
// 从 index.js 里抽出来的；行为没变。

import { parseThought } from '../tools/mind.js';
import { actionPrompt } from '../tools/autonomous.js';
import { parseLearned } from '../tools/learning.js';
import { splitBubbles } from '../transport/bubbles.js';
import { inQuietHours } from '../util/quiet.js';
import { createSelfState } from './self-state.js';

export function createBackground({
  config,
  logger,
  trace,
  dataDir,
  manager,
  mind,
  autonomous,
  learning,
  chatlog,
  android,
  isOwner,
  selfId,
  sendText,
  runScratchAgent,
}) {
  const mindState = createSelfState(dataDir);

  let mindTimer = null;
  let actTimer = null;
  let actBusy = false;
  let learnTimer = null;
  let learnWarmup = null;
  let learnBusy = false;

  async function thinkOnce() {
    if (mind.inQuiet()) return;
    const all = manager.activeSessions();

    // 每次只挑一个会话思考，绝不把多人的对话混进同一个提示词。
    //
    // 之前 currentMindContext() 把所有会话的 lastMessage 拼成一整段
    // 【最近联络过你的人】喂给模型，再由它输出 about=某个 session。一旦它
    // 把 A 说的话记到 B 的 session 上，念头就会在 B 的对话里被说出来，
    // 等于把别人的聊天内容泄露给第三个人——实测发生过。
    //
    // 现在信息边界跟会话边界对齐：单次思考只看得到一个人。代价是想不了
    // 「把 A 和 B 的话放一起」这种事，但那本来就不该想。
    const target = all.length > 0 ? all[Math.floor(Math.random() * all.length)] : null;

    const people = target
      ? [{
          session: target.sessionKey,
          who: `${target.scope === 'group' ? '群' : 'TA'}:${target.peerId}`,
          // 只给这个会话自己的最后一句，别人的一律不传
          recent: target.lastMessage || '',
          ago: '一会儿',
        }]
      : [];

    const existing = mind.active(6, target?.sessionKey).map((t) => `- ${t.text}`).join('\n') || '（没什么）';
    const st = mindState.read();
    const prompt = mind.thinkPrompt({
      people,
      existing,
      now: new Date().toLocaleString('zh-CN', { hour12: false }),
      mood: st.mood || '还行',
      energy: st.energy || '还行',
    });

    let text;
    try {
      text = await runScratchAgent('mind', prompt);
    } catch (err) {
      logger.warn?.(`[mind] 生成念头失败: ${err?.message || err}`);
      return;
    }

    try {
      const parsed = parseThought(text);
      if (!parsed?.thought) return;
      const about = String(parsed.about || '');
      // about 只认本次思考看到的那一个会话。传别人的 session 直接丢掉——
      // 模型可能从【已经在转的事】里捡到旧 session 值，那不该被采纳。
      const allowed = new Set(people.map((p) => p.session));
      mind.add({
        text: parsed.thought,
        about: allowed.has(about) ? about : '',
        urge: Number(parsed.urge) || 0,
        mood: String(parsed.mood || ''),
      });
      if (parsed.mood && String(parsed.mood).length <= 20) {
        mindState.write({ mood: parsed.mood, ts: Date.now() });
      }
    } catch (err) {
      logger.warn?.(`[mind] 生成念头失败: ${err?.message || err}`);
    }
  }

  async function actOnce() {
    if (actBusy) return;
    const cfg = config.autonomous ?? {};
    const verdict = autonomous.shouldAct({
      enabled: cfg.enabled !== false,
      chance: Number(cfg.chance ?? 0.15),
      maxPerDay: Number(cfg.maxPerDay ?? 4),
      cooldownHours: Number(cfg.cooldownHours ?? 2),
      quiet: cfg.quiet ?? '2-8',
    });
    if (!verdict.go) {
      trace(`[auto] 这轮不动：${verdict.why}`);
      return;
    }

    // 手机是不是真的连着。
    //
    // 以前是 !!android——桥接对象在配置开了就永远在，所以一直以为有手机。
    // 实际 adb 没有设备，一半的自主活动都在「翻手机 / 看屏幕」，每次都白跑
    // 一趟才由模型发现连不上（22 条记录里 10 条这样）。
    let hasPhone = false;
    if (android) {
      try {
        const list = await android.devices();
        hasPhone = Array.isArray(list) && list.some((d) => d?.state === 'device');
      } catch {
        hasPhone = false;
      }
    }

    // 挑一件她此刻想干的。有念头就顺着念头走，没念头就随机
    const thoughts = mind.active(3);
    const seed = thoughts[0]?.text ?? '';
    const plan = autonomous.planAction({ thought: seed, android: hasPhone });
    if (!plan) {
      trace('[auto] 没有能做的事');
      return;
    }

    actBusy = true;
    trace(`[auto] 开始：${plan.label}${seed ? `（念头：${seed}）` : ''}`);
    try {
      const prompt = actionPrompt({ kind: plan.kind, thought: seed, android: hasPhone });
      const text = await runScratchAgent('act', prompt);

      // 她要是说了什么，就记下来；顺便把对应的念头标成已处理
      const said = String(text || '').trim();
      autonomous.record({
        kind: plan.kind,
        thought: seed,
        ok: !!said,
        detail: said.slice(0, 300),
      });
      if (thoughts[0]) mind.markActed(thoughts[0]);
      trace(`[auto] 完成：${plan.label} → ${said.slice(0, 80) || '（没说话）'}`);

      // 她干完想说的话，可以主动发给主人（复用 proactive 的通道）
      if (said && cfg.tellOwner !== false) {
        await sayToOwner(said, plan.label).catch((err) => {
          trace(`[auto] 告诉主人失败: ${err?.message || err}`);
        });
      }
    } catch (err) {
      autonomous.record({ kind: plan.kind, thought: seed, ok: false, detail: String(err?.message || err) });
      trace(`[auto] 失败：${plan.label} ${err?.message || err}`);
    } finally {
      actBusy = false;
    }
  }

  /**
   * 把一句话主动发给主人（没 QQ 通道就只记日志）。
   *
   * 两个必须挡住的坑：
   *   1. 不能回退到「随便挑一个会话」。之前是 `?? targets[0]`，而 targets[0]
   *      有可能是机器人自己那个会话（bot 号给 bot 号发私聊），于是主动说一句
   *      就自己收到一句。找不到主人就干脆不说，别乱发。
   *   2. bot 自己的 UIN 要显式排除。会话表里出现 selfId 说明是自发自收的回声，
   *      拿它当收件人没有任何意义。
   */
  async function sayToOwner(text, why = '') {
    const self = String(selfId || '');
    const targets = manager
      .activeSessions()
      .filter((s) => s.scope === 'c2c')
      .filter((s) => String(s.peerId) !== self); // 排除自己
    const target = targets.find((s) => isOwner(s.peerId));
    if (!target?.replyTarget) {
      trace(`[auto] 找不到主人的会话，这句先不发：${text.slice(0, 60)}`);
      return;
    }
    const msg = why ? `${text}` : text;
    const bubbles = splitBubbles(msg, Number(config.bubbleMaxChars ?? 90), Number(config.maxBubbles ?? 3));
    for (const b of bubbles) {
      await sendText(target.replyTarget, b);
    }
    trace(`[auto] 已发给主人：${msg.slice(0, 60)}`);
  }

  async function learnOnce() {
    // 同时只跑一轮，别让上一轮没跑完又叠一轮
    if (learnBusy) return;
    // 没新内容就不白烧一次模型调用
    if (!chatlog.hasNewSince(learning.lastLearn)) return;
    if (inQuietHours(config.learn?.quiet ?? '3-8')) return;

    learnBusy = true;
    try {
      const sample = Math.max(10, Number(config.learn?.sample ?? 60));
      const rows = chatlog.recent(sample);
      // 太少没什么可抽的，只把时间点推过去
      if (rows.length < 4) {
        learning.lastLearn = chatlog.lastTs() || Date.now();
        trace(`[learn] 流水只有 ${rows.length} 条，这轮跳过`);
        return;
      }
      trace(`[learn] 开始扫描 ${rows.length} 条流水（已会 ${learning.count} 条）`);

      const existing =
        learning
          .list()
          .slice(-20)
          .map((e) => `- ${e.item}${e.meaning ? '＝' + e.meaning : ''}`)
          .join('\n') || '';

      const text = await runScratchAgent('learn', learning.prompt({
        chat: chatlog.format(rows),
        existing,
      }));
      const got = parseLearned(text);
      const added = learning.addMany(got.map((e) => ({ ...e, from: '聊天记录' })));

      // 学到没学到都把时间点推到当前，免得反复扫同一批
      learning.lastLearn = chatlog.lastTs() || Date.now();
      // 顺手把过时的梗清掉——语言是会烂的，梗尤其
      const pruned = learning.prune();
      if (pruned > 0) learning.save();
      if (added > 0) {
        // 用 trace 不用 logger.info：logger 只进 dsh 自己的日志，plugin.log 里看不到，
        // 而「她到底学没学到东西」是排查这个功能时最想看的一行。
        trace(`[learn] 这轮学到 ${added} 条${pruned ? `，顺手清掉 ${pruned} 条过时的` : ''}`);
      } else if (pruned > 0) {
        trace(`[learn] 没新东西，清掉 ${pruned} 条过时的`);
      }
    } catch (err) {
      trace(`[learn] 扫描失败: ${err?.message || err}`);
    } finally {
      learnBusy = false;
    }
  }

  /** 启动三个后台定时器（在插件 apply 的末尾调用一次） */
  function start() {
    if (mind.enabled) {
      const mindMinutes = Math.max(1, Number(config.mind?.minutes ?? 40));
      mindTimer = setInterval(() => {
        void thinkOnce().catch((err) => {
          logger.warn?.(`[mind] 思考出错: ${err?.message || err}`);
        });
      }, mindMinutes * 60 * 1000);
      mindTimer.unref?.();
      logger.info?.(`[im-onebot] 自主思考已启用，每 ${mindMinutes} 分钟一次`);
    }

    if (config.autonomous?.enabled !== false) {
      const actMinutes = Math.max(5, Number(config.autonomous?.minutes ?? 20));
      actTimer = setInterval(() => {
        void actOnce().catch((err) => {
          trace(`[auto] 出错: ${err?.message || err}`);
        });
      }, actMinutes * 60 * 1000);
      actTimer.unref?.();
      trace(
        `自主活动已启用，每 ${actMinutes} 分钟看一次要不要动` +
          `（一天最多 ${config.autonomous?.maxPerDay ?? 4} 次，手机${android ? '已连' : '没连'}）`,
      );
    } else {
      trace('自主活动是关着的');
    }

    if (config.learn?.enabled !== false) {
      const firstMs = Math.max(0.5, Number(config.learn?.firstDelayMinutes ?? 3)) * 60 * 1000;
      const everyMs = Math.max(5, Number(config.learn?.minutes ?? 30)) * 60 * 1000;
      // 启动后先扫一次，把离线期间攒下的补上
      learnWarmup = setTimeout(() => {
        void learnOnce().catch((err) => {
          trace(`[learn] 出错: ${err?.message || err}`);
        });
      }, firstMs);
      learnWarmup.unref?.();
      learnTimer = setInterval(() => {
        void learnOnce().catch((err) => {
          trace(`[learn] 出错: ${err?.message || err}`);
        });
      }, everyMs);
      learnTimer.unref?.();
      trace(`自主学习已启用，每 ${Math.round(everyMs / 60000)} 分钟扫一次`);
    } else {
      trace('自主学习已关闭（config.learn.enabled=false）');
    }
  }

  /** 插件停止时把定时器都清掉 */
  function stop() {
    if (mindTimer) { clearInterval(mindTimer); mindTimer = null; }
    if (actTimer) { clearInterval(actTimer); actTimer = null; }
    if (learnTimer) { clearInterval(learnTimer); learnTimer = null; }
    if (learnWarmup) { clearTimeout(learnWarmup); learnWarmup = null; }
  }

  return { start, stop, thinkOnce, actOnce, sayToOwner, learnOnce };
}
