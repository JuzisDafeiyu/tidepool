// @ts-check
/**
 * xi-proactive —— 汐的空闲时间（让她「活过来」的第一层）。
 *
 * 照旧栈 `src/proactive/activity.ts` 的口径：
 *   1. 手上没活够久（默认 10 分钟）才轮到「她自己的时间」；
 *   2. 不给她任务、不给进度、不给配额（AGENCY 2.3：决策权在她）；
 *   3. 她可以什么都不做（回 [安静]），也可以动手（用工具），玩够了回 [玩够了]；
 *   4. 连续安静就放慢叫醒节奏（45→90→180→300 秒封顶），不砍机会。
 *
 * 第一版只做骨架：空闲检测 + 叫醒一轮 + 退避 + 出口。
 * 还没接：手机/视频/游戏这些「她可以玩的东西」，以及连玩循环。
 */
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import z from '@deepseek-ai/schemastery';
import { shouldNudgeWeekly, weekKeyOf } from './lib/weekly.js';
import { decideImageKick } from './lib/kick.js';

export const name = 'xi-proactive';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const inject = ['xiCore', 'xiOnebot', 'agents', 'agentPresets', 'agentDefaultModel'];

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  enabled: z.boolean().default(false).description('启用空闲时间（她自己找事做、偶尔主动开口）'),
  idleMinutes: z.number().default(10).description('空闲多久才算「她自己的时间」'),
  decisionSec: z.number().default(45).description('两轮之间隔多少秒'),
  maxRounds: z.number().default(10).description('一次空闲最多叫醒几轮（成本闸门）'),
  quietStopAfter: z
    .number()
    .default(3)
    .description('连续几次都不出声就当她玩腻了、这段收工（别硬叫醒）'),
  ownerQq: z.number().default(0).description('橘子 QQ（主动消息发给谁）'),
  quietStartHour: z.number().default(23).description('免打扰开始小时'),
  quietEndHour: z.number().default(8).description('免打扰结束小时'),
  weeklyReview: z
    .boolean()
    .default(true)
    .description('周日晚上的空闲轮，顺口问一句「这周快过完了，想不想写两句」（不写也没事）'),
  weeklyReviewHour: z.number().default(20).description('周日晚从几点起可以问（默认 20 点）'),
});

const DEFAULTS = {
  enabled: false,
  idleMinutes: 10,
  decisionSec: 45,
  maxRounds: 10,
  quietStopAfter: 3,
  ownerQq: 0,
  quietStartHour: 23,
  quietEndHour: 8,
  weeklyReview: true,
  weeklyReviewHour: 20,
  checkIntervalMs: 2 * 60_000,
  maxQuietBackoffMs: 300_000,
};

const SILENT_MARKER = '[安静]';
const SLEEP_BACK_MARKER = '[再睡会]';
const PLAY_EXIT_MARKER = '[玩够了]';

/**
 * 这一轮的输入：不是「系统派活」，而是「她自己的状态」。
 *
 * 区别很关键（用户 20261102：「能不能让她主动醒过来，不是叫醒」）：
 *   - 不说「现在是空闲时间，你干点啥」——那像系统派任务；
 *   - 说「你自己待着，没什么特别的事」——她本来就在，只是恰好醒了一下。
 * 她可以选择说话、做事，也可以 `[再睡会]` 翻个身接着待着（不是「任务完成」）。
 */
function buildActivityInput(musing, reason = 'idle', weekly = '') {
  // 心情驱动：她不是「闲得没事」，是「心里有点事」
  if (reason === 'mood') {
    return [
      '（你心里有点事，说不上来是什么滋味。',
      '- 想说就说一句；不想说就回 ' + SLEEP_BACK_MARKER + '，不用勉强',
      '- 没有人在等你回话',
      '）',
    ].join('\n');
  }

  const lines = ['（你自己待了一会儿，没什么特别的事。'];
  if (musing) {
    lines.push(`- 你刚才好像在想：${musing}`);
  }
  lines.push(
    '- 想动一动就说点什么、做点什么；不想动就回 ' + SLEEP_BACK_MARKER + '，翻个身接着待着',
    // 有本子 / 自学笔记可用了，但只给「想」的入口，不给任务（AGENCY 1、5 章）
    '- 想写两句就写：本子里记一句，或者突然想弄明白一件事就去查，看明白了用 learn_note 记下来' +
      '（学一半没兴趣就不学了，不写也行——这不是功课，没有进度，也没人查）',
    // 在场感：只给「可以看一眼」的入口，不催她看（旧栈 desktop-watch 的规矩：按需，不定时）
    '- 想知道他这会儿在忙什么，可以 presence_peek 瞄一眼；不想看就不看',
    '- 没有该做的事，也没有人在等你回话',
    // 退出键要说清「腻了就退」，不是「时间到了才退」——她自己觉得够了就该停
    '- 玩腻了、不想玩了就回 ' + PLAY_EXIT_MARKER + '，不用硬撑着——待着也是待着，没人规定要一直有动静',
  );
  if (weekly) lines.push(weekly);
  lines.push('）');
  return lines.join('\n');
}

/**
 * 一轮回复该算什么（纯函数，单测直接调）。
 *
 * 优先级照旧栈：`[玩够了]` 最先判（她这轮既说"够了"又顺手说了别的，那句别的话要发出去）；
 * 其次才是安静；剩下才是正常说话。
 *
 * @returns {{kind:'exit', farewell:string} | {kind:'quiet'} | {kind:'speak', text:string}}
 */
export function classifyReply(reply) {
  const text = String(reply ?? '').trim();
  if (text.includes(PLAY_EXIT_MARKER)) {
    return { kind: 'exit', farewell: text.replaceAll(PLAY_EXIT_MARKER, '').trim() };
  }
  if (!text || text.includes(SILENT_MARKER) || text.includes(SLEEP_BACK_MARKER)) {
    return { kind: 'quiet' };
  }
  return { kind: 'speak', text };
}

/** 免打扰（支持跨午夜；start===end 不启用） */
function isInQuietHours(hour, start, end) {
  if (start === end) return false;
  if (start <= end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const core = ctx.get?.('xiCore', false);
  // 归属只有一个出口：xi-core 的 ownerQq（插件的 ownerQq 留作显式覆盖）
  if (!cfg.ownerQq) cfg.ownerQq = Number(core?.ownerQq ?? 0) || 0;
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-proactive] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-proactive] ${t}`),
    debug: (t) => ctx.logger?.debug?.(`[xi-proactive] ${t}`),
  };

  let timer = null;
  /**
   * 下一拍的重试定时器。
   *
   * **必须跟踪**：之前这里直接 `setTimeout(...)` 不管，插件热重载后旧定时器还在跑，
   * 每次都撞上 `cannot get required service "agentPresets" in inactive context`，
   * 失败又重排 —— 一晚上刷了 1492 行日志（20261102 实测）。
   */
  let retryTimer = null;
  /** 「结果出来了，叫醒她」的待发定时器（同一时刻只排一个） */
  let kickTimer = null;
  /** 上次这样叫醒她的时间（防连发画图时刷屏） */
  let lastKickAt = 0;
  /** 插件已卸载：所有定时器/回调看到它就停 */
  let disposed = false;
  /** 上一次「有动静」的时间（说话 / 她自己行动 / 刚收工） */
  let lastActivityAt = Date.now();
  /** 连续几轮选择安静 */
  let quietStreak = 0;
  /** 这一轮空闲已经叫醒了几次 */
  let roundsInRun = 0;
  /** 正在跑（防重入） */
  let running = false;
  /** 这一段是否已经收工（她回 [玩够了] 就停到下次空闲） */
  let sessionDone = false;
  /**
   * 当前正在跑的那一轮的 agent 句柄。
   *
   * dsh 更新/退出时要「优雅退出」，如果她正好在空闲轮里生成回复，
   * 进程会一直等到 deadline 超时（用户 20261102 截图：desktop.update 被拒）。
   * dispose 时主动放掉它，别让 dsh 干等。
   */
  let activeHandle = null;

  /*
   * 周日晚上的「这周快过完了」：按周记一次，错过不补。
   * 落盘只存「上次问过哪一周」，不存她写没写——写不写不是账。
   */
  const weeklyFile = path.join(
    core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data'),
    'persona',
    'weekly-review.json',
  );
  let lastWeekKey = null;
  let weeklyLoaded = false;
  const loadWeekly = async () => {
    try {
      const parsed = JSON.parse(await fs.readFile(weeklyFile, 'utf8'));
      if (parsed && typeof parsed.lastWeekKey === 'string') lastWeekKey = parsed.lastWeekKey;
    } catch {
      /* 没问过就没有，正常 */
    }
  };
  const saveWeekly = async () => {
    try {
      await fs.mkdir(path.dirname(weeklyFile), { recursive: true });
      await fs.writeFile(weeklyFile, JSON.stringify({ lastWeekKey }, null, 2), 'utf8');
    } catch {
      /* 记不住问过没问过，最多多问一句 */
    }
  };
  void loadWeekly();

  /**
   * 这一轮要不要顺口问一句周末复盘。
   * 只在 idle 轮、周日晚、这周没问过、且她这周确实有经历时才问。
   * 这里**只生成**；真正记「这周问过了」要等消息发进会话之后（见 runRound）。
   */
  const maybeWeeklyNudge = async (reason) => {
    if (reason !== 'idle' || cfg.weeklyReview === false) return '';
    if (!weeklyLoaded) {
      await loadWeekly();
      weeklyLoaded = true;
    }
    if (!shouldNudgeWeekly({ now: new Date(), lastWeekKey, hour: cfg.weeklyReviewHour })) return '';
    const mem = ctx.get?.('xiMemory', false);
    return mem?.weeklyReviewText?.(7, { memoryWritable: mem?.writeEnabled === true }) ?? '';
  };

  /** 建 agent（和 xi-dialog 同一套） */
  const createAgent = async (resolved, sessionId) => {
    const selection = ctx.agentDefaultModel?.currentSelection?.();
    let lastError;
    let sid = sessionId;
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      if (disposed) throw new Error('插件已卸载');
      try {
        return await ctx.agents.create({
          sessionId: sid,
          agentOptions: selection && selection.provider ? selection : undefined,
          meta: {
            cwd: core?.paths?.repoRoot ?? path.resolve(HERE, '../..'),
            ...(resolved?.id ? { agentPreset: resolved.id } : {}),
          },
          setup: async (agentCtx) => {
            await ctx.agentPresets.mount(agentCtx, resolved?.id ?? 'xi');
          },
        });
      } catch (error) {
        lastError = error;
        const message = String(error);
        // 固定 sessionId 撞上「已存在」（上次没释放干净 / 删了文件但内存还记着）→
        // 换一个带时间戳的，别卡在这个 id 上反复失败
        if (/already exists/i.test(message)) {
          sid = `${sessionId}:${Date.now()}`;
          continue;
        }
        if (!/no agent factory/i.test(message)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    throw lastError ?? new Error('createAgent 重试失败');
  };

  /**
   * 收这一轮的 assistant 文本（和 xi-dialog 同款，含兜底）。
   *
   * `whenIdle()` 可能 reject 或永远不 resolve，不兜住的话这一轮永远挂着，
   * 后面所有轮次都被 `running=true` 挡住（等于她再也不醒了）。
   */
  const collectReply = (handle, sessionId) =>
    new Promise((resolve) => {
      const parts = [];
      let done = false;
      let off = null;
      let timer = null;
      let grace = null;
      /* 20261125：和 xi-dialog 同款按轮次收（界面占着这条会话时 whenIdle 会先落定，收上来是空） */
      let myTurn = null;

      const finish = () => {
        if (done) return;
        done = true;
        try {
          if (typeof off === 'function') off();
        } catch {
          /* 忽略 */
        }
        if (timer) clearTimeout(timer);
        if (grace) clearTimeout(grace);
        if (silence) clearTimeout(silence);
        resolve(parts.join(''));
      };

      /* 20261125 第二版：whenIdle 在空闲 agent 上会立刻落定，别把它当成「这一轮跑完了」 */
      let silence = null;
      const bumpSilence = () => {
        if (silence) clearTimeout(silence);
        silence = setTimeout(() => {
          log.warn('空闲轮 60s 没动静，先按已收到的处理');
          finish();
        }, 60_000);
        silence.unref?.();
      };
      const afterIdle = () => {
        if (grace) clearTimeout(grace);
        if (myTurn !== null) return; // 已经在跑：等 turn/end / 静默兜底
        grace = setTimeout(() => {
          log.warn('投给界面那条 agent 的这一轮迟迟没开始（15s），先收尾');
          finish();
        }, 15_000);
        grace.unref?.();
      };

      off = ctx.on?.('session/event', (session, event) => {
        if (String(session?.id) !== sessionId) return;
        try {
          const type = String(event?.type ?? '');
          const turn = Number(event?.data?.turn ?? 0);
          if (type === 'turn/start') {
            if (myTurn === null) {
              myTurn = turn;
              if (grace) clearTimeout(grace);
              bumpSilence();
            }
            return;
          }
          if (myTurn === null) return;
          if (turn !== myTurn) return;
          if (type === 'turn/end') {
            finish();
            return;
          }
          bumpSilence();
          if (type === 'assistant/message') {
            for (const block of event.data?.message?.content ?? []) {
              if (block?.type === 'text' && block.text) parts.push(block.text);
            }
            return;
          }
        } catch {
          /* 忽略 */
        }
      });

      Promise.resolve(handle.agent.whenIdle()).then(afterIdle, (error) => {
        log.warn(`空闲轮等回复出错：${String(error)}`);
        finish();
      });

      timer = setTimeout(() => {
        log.warn('空闲轮等回复超时（180s），先按已收到的处理');
        finish();
      }, 180_000);
      timer.unref?.();
    });

  /**
   * 读一条她自己「冒出来的念头」（旧栈 musing：importance=1，只想不说的那种）。
   * 有就注入「你刚才好像在想……」，让她这次醒来是接着自己的念头，不是被系统点名。
   * 读不到就返回空——没有念头也是正常的，不该硬编一句。
   */
  const readMusing = async () => {
    try {
      const mem = ctx.get?.('xiMemory', false);
      if (!mem?.profileMemories) return '';
      const items = await mem.profileMemories(8);
      const hit = (items ?? []).find((item) => /musing|念头/i.test(String(item?.type ?? '')));
      const text = String(hit?.content ?? '').trim();
      return text ? text.slice(0, 120) : '';
    } catch {
      return '';
    }
  };

  /** 这一拍该隔多久（连续安静就放慢，不砍机会） */
  const currentDelayMs = () => {
    const base = Math.max(10_000, cfg.decisionSec * 1_000);
    if (quietStreak <= 1) return base;
    return Math.min(cfg.maxQuietBackoffMs, base * 2 ** (quietStreak - 1));
  };

  /**
   * 这一段收工：放掉 agent，等下次空闲再开新的一段。
   *
   * **为什么不能每轮 dispose**：`runRound` 每 45 秒跑一轮，如果每轮都 `createAgent`，
   * dsh 的会话列表里就会每 45 秒多出一条「未命名」（20261102 用户截图：堆了十几条）。
   * 一段共用一个 agent —— 10 轮只是同一段会话里的 10 次 followup，**她还记得上一轮说过什么**。
   */
  const endSession = async () => {
    sessionDone = true;
    lastActivityAt = Date.now(); // 重新计空闲：过一会儿再开始新的一段
    const handle = activeHandle;
    activeHandle = null;
    if (!handle) return;
    try {
      await handle.dispose();
    } catch {
      /* 忽略 */
    }
  };

  /** 跑一轮「她自己的时间」；reason: idle（闲下来）| mood（心里有事） */
  const runRound = async (reason = 'idle') => {
    if (disposed || running || sessionDone) return;
    // 到成本闸门：这段收工（不然 tick 会一直空转进来又 return）
    if (roundsInRun >= cfg.maxRounds) {
      log.info(`空闲时间：到轮数上限（${cfg.maxRounds}），这段收工`);
      await endSession();
      return;
    }
    // 心情驱动是「额外的」，不该把空闲轮次的额度吃光
    if (reason === 'mood' && roundsInRun >= cfg.maxRounds + 2) return;

    const persona = ctx.get?.('xiPersona', false);
    if (persona?.isSleeping?.()) return;
    if (isInQuietHours(new Date().getHours(), cfg.quietStartHour, cfg.quietEndHour)) return;

    running = true;
    try {
      // 一段只建一次 agent：同段内所有轮次共用（少产生十几条「未命名」会话，也让她记得上一轮）
      if (!activeHandle) {
        const resolved = await ctx.agentPresets.resolve();
        activeHandle = await createAgent(resolved, `private:${cfg.ownerQq || 0}`);
        log.debug?.('空闲时间：开了一段新会话');
      }
      const handle = activeHandle;
      const sid = handle.agent.session?.id;

      // 这一轮是她自己的时间：手机域据此走「自己玩」（不是被他派活）
      try {
        ctx.get?.('xiPhone', false)?.markSelfInitiated?.(sid);
      } catch {
        /* 手机域没装 / 出错都不影响空闲轮 */
      }

      // trace 据此把这一轮记成 selfInitiated（周视图的「她自己起了几轮」靠它）
      try {
        ctx.get?.('xiTrace', false)?.markSelfInitiated?.(sid);
      } catch {
        /* trace 没装 / 出错都不影响空闲轮 */
      }

      try {
        const musing = await readMusing();
        const weekly = await maybeWeeklyNudge(reason);
        const replyPromise = collectReply(handle, sid);
        await handle.agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: buildActivityInput(musing, reason, weekly) }],
          source: { kind: 'user' },
        });
        // 消息真进了会话才算「这周问过了」；构建失败/发不进去不占这一周
        if (weekly) {
          lastWeekKey = weekKeyOf(new Date());
          void saveWeekly();
          log.info('空闲时间：这周快过完了，问了一句想不想写两句（写不写由她）');
        }
        const reply = (await replyPromise).trim();

        roundsInRun += 1;
        lastActivityAt = Date.now();

        const classified = classifyReply(reply);

        // 这段「她自己的时间」也是一段经历：什么也没干、发呆，同样是日子的一部分
        const noteIdleRun = (why) => {
          try {
            ctx.get?.('xiMemory', false)?.noteExperience?.({
              kind: 'idle',
              title: '待着',
              detail: `${roundsInRun} 轮，${why}`,
              source: 'proactive',
            });
          } catch {
            /* 记经历失败不影响收工 */
          }
        };

        if (classified.kind === 'exit') {
          // 照旧栈：`[玩够了]` 标记之外的话是她的道别，要发出去（别把她的话吞了）
          const farewell = classified.farewell;
          quietStreak = 0;
          log.info(`空闲时间：她说玩够了（共 ${roundsInRun} 轮）${farewell ? `｜道别：${farewell.slice(0, 80)}` : ''}`);
          if (farewell && cfg.ownerQq) {
            try {
              await ctx.xiOnebot.sendPrivateMsg(cfg.ownerQq, [{ type: 'text', data: { text: farewell } }]);
            } catch (error) {
              log.warn(`道别发送失败：${String(error)}`);
            }
          }
          // 道别发完再收工（endSession 会放掉 agent）
          noteIdleRun('玩够了');
          await endSession();
          return;
        }

        if (classified.kind === 'quiet') {
          quietStreak += 1;
          // 连续几次都不出声 = 她这会儿确实不想说话（玩腻了），这段收工，别硬叫醒她
          if (quietStreak >= cfg.quietStopAfter) {
            log.info(`空闲时间：连续 ${quietStreak} 次没出声，她应该不想玩了，这段收工`);
            noteIdleRun('不想说话');
            await endSession();
            return;
          }
          log.info(
            `空闲时间：她${reply.includes(SLEEP_BACK_MARKER) ? '翻个身接着待着' : '选择安静'}` +
              `（连续 ${quietStreak} 次，下一次醒 ${Math.round(currentDelayMs() / 1000)} 秒后）`,
          );
          return;
        }

        quietStreak = 0;
        log.info(`空闲时间：她说「${classified.text.slice(0, 100)}」`);

        if (cfg.ownerQq) {
          try {
            await ctx.xiOnebot.sendPrivateMsg(cfg.ownerQq, [{ type: 'text', data: { text: classified.text } }]);
          } catch (error) {
            log.warn(`主动消息发送失败：${String(error)}`);
          }
        }
      } finally {
        // **不在这里 dispose**：这一段还要接着用（下一轮 followup 同一个会话，见 endSession）
        // 但手机域要按「一轮」收尾：任务/玩耍状态回 idle、玩耍流水落盘（旧栈 activity 循环同款）
        try {
          ctx.get?.('xiPhone', false)?.settleTurn?.(sid);
        } catch {
          /* 收尾失败不影响空闲轮 */
        }
      }
    } catch (error) {
      log.warn(`空闲活动这一轮失败：${String(error)}`);
      try {
        ctx.get?.('xiObserve', false)?.reportError?.({
          level: 'error',
          component: 'proactive',
          event: 'round_failed',
          message: String(error?.message ?? error),
          error,
        });
      } catch {
        /* 上报失败不影响主流程 */
      }
    } finally {
      running = false;
      // 下一拍按退避节奏再来（跟踪定时器，卸载时能清掉）
      if (!disposed && !sessionDone) {
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => void runRound(), currentDelayMs());
        retryTimer.unref?.();
      }
    }
  };

  /**
   * 有事发生了，问她要不要现在醒一下（目前只有画图结果用）。
   *
   * **不是「通知推送」**：它只是叫醒一个她自己的轮次；说什么、说不说，
   * 仍由她按 `xi:image` 段里的事实自己决定（见 `xi-image/lib/outcomes.js`）。
   * @param {{reason?: string, delayMs?: number}} [opts]
   */
  const requestRound = (opts = {}) => {
    const persona = ctx.get?.('xiPersona', false);
    const decision = decideImageKick({
      enabled: cfg.enabled === true,
      running,
      sleeping: Boolean(persona?.isSleeping?.()),
      quiet: isInQuietHours(new Date().getHours(), cfg.quietStartHour, cfg.quietEndHour),
      pending: Boolean(kickTimer),
      msSinceActivity: Date.now() - lastActivityAt,
      now: Date.now(),
      lastKickAt,
      delayMs: Number(opts.delayMs ?? 6_000),
    });
    if (!decision.kick) {
      log.debug(`不叫醒她：${decision.why}`);
      return { scheduled: false, why: decision.why };
    }
    lastKickAt = Date.now();
    // 新的一段 / 上一段已收工，per-round 计数要放开
    sessionDone = false;
    kickTimer = setTimeout(() => {
      kickTimer = null;
      // 叫醒会跑一轮；这一轮从「刚被叫」开始算，别被 tick 的 idleMinutes 门槛挡住
      lastActivityAt = Date.now() - cfg.idleMinutes * 60_000;
      void runRound(opts.reason === 'image' ? 'idle' : 'idle');
    }, decision.delayMs);
    kickTimer.unref?.();
    log.info(`叫醒她一下（${Math.round(decision.delayMs / 1000)} 秒后）：${decision.why}`);
    return { scheduled: true, delayMs: decision.delayMs };
  };

  /** 心跳：判断该不该开始一段 */
  const tick = () => {
    if (disposed || !cfg.enabled || running) return;
    if (Date.now() - lastActivityAt < cfg.idleMinutes * 60_000) return;
    // 空闲门槛又够了：上一段已经收工的话，这里开新的一段（而不是永远不再主动）
    if (sessionDone) {
      sessionDone = false;
      roundsInRun = 0;
      quietStreak = 0;
      log.info('空闲时间：又开始新的一段');
    }
    void runRound();
  };

  // 他说了话 → 重置空闲计时 + 结束这一段（她该回到对话里）
  ctx.on?.('xi/message', () => {
    lastActivityAt = Date.now();
    quietStreak = 0;
    roundsInRun = 0;
    // 他说话了：把这一段空闲 agent 放掉（不然旧会话挂着，下一轮还会复用它）
    if (!sessionDone) void endSession();
    sessionDone = false;
  });

  /**
   * 心情跨过阈值（闷气/难受/低落）→ 她自己醒一下。
   *
   * 这是「被自己的状态唤起」，不是「时间到了」：
   *   - 冷却由 xi-persona 侧做（默认 30 分钟），这里只防「刚说完话又冒出来」；
   *   - 正在对话（60 秒内说过话）不打断他；
   *   - 睡着 / 免打扰交给 runRound 内部再判一次。
   */
  ctx.on?.('xi/mood-shift', (payload) => {
    if (disposed || !cfg.enabled) return;
    if (running) return;
    if (Date.now() - lastActivityAt < 60_000) return;
    log.info(
      `心情变了（${payload?.reason ?? '?'}：闷气 ${Math.round(payload?.snapshot?.sulk ?? 0)} / ` +
        `难受 ${Math.round(payload?.snapshot?.distress ?? 0)} / 情绪价 ${Math.round(payload?.snapshot?.valence ?? 0)}），` +
        '她自己醒一下',
    );
    sessionDone = false;
    lastActivityAt = Date.now();
    void runRound('mood');
  });

  timer = setInterval(tick, cfg.checkIntervalMs);
  timer.unref?.();
  ctx.on?.('dispose', () => {
    // 先立旗，再清定时器：清掉之前已经进队的回调看到 disposed 会直接退出
    disposed = true;
    if (timer) clearInterval(timer);
    timer = null;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    if (kickTimer) clearTimeout(kickTimer);
    kickTimer = null;
    // 正在跑的那一轮：立刻放掉 agent 句柄，别让 dsh 等它生成完
    if (activeHandle) {
      try {
        void activeHandle.dispose?.();
        log.info('[dispose] 放掉正在跑的空闲轮 agent');
      } catch {
        /* 忽略 */
      }
      activeHandle = null;
    }
  });

  /*
   * 对外只开一个口：`requestRound()` —— 有事发生了叫她醒一下（画图结果用）。
   * 别的插件**不许**借这个口发「通知」：它不接收要发出去的文案，只说「该醒了」。
   */
  try {
    ctx.provide?.('xiProactive', {
      requestRound,
      isEnabled: () => cfg.enabled === true,
    });
  } catch (error) {
    log.warn(`provide('xiProactive') 失败：${String(error)}`);
  }

  log.info(
    `空闲活动已${cfg.enabled ? '启用' : '关闭'}` +
      `（空闲满 ${cfg.idleMinutes} 分钟触发 / 每 ${Math.round(cfg.checkIntervalMs / 60_000)} 分钟检查 / ` +
      `最多 ${cfg.maxRounds} 轮 / 免打扰 ${cfg.quietStartHour}~${cfg.quietEndHour} 点）`,
  );
}
