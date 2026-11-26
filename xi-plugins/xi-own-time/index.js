// @ts-check
/**
 * xi-own-time —— 她自己的时间（W2：独立会话 + 状态/时间线 + 开一段）
 *
 * 设计：`md/migrate/空闲时间/空闲时间.md`（20261103 定稿）。这一版只做 **W2**：
 *   - 会话是 `self:<qq>:<日期>`（**不是** private，不进他的会话列表，建完归档）；
 *   - 状态机 / 时间线 / 活力三件事一起记账（`lib/session.js`）；
 *   - 空闲够了才开一段；一轮结束：空输出 = 收工，说了话 = 歇一会儿再来一轮；
 *   - 他插话 → 挂起（手头事不清空）；说「别玩了」→ 停；说「去玩吧」→ 立刻放行。
 *
 * **W5 已接**：`message_him` / `share_to_him`（注册在下面的 `registerTool` 段，判词/图片/去重在 `lib/reach.js`）；
 *   睡前那句由她在段内自己说（`kind:'goodnight'`），活力 <25 时段内问一次、系统不代发。
 * **W6 / W8 已做**：日记私事标记（`xi-journal`）、「她的时间」界面分区（`xi-config-ui`）。
 * **还没接**：自由玩手机/看视频（那要等 gpu-lock 与手机域让路）。
 * 默认 `enabled=false`：不开就跟以前一样，她不会自己动。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import z from '@deepseek-ai/schemastery';

import { createOwnState } from './lib/state.js';
import { createTimeline } from './lib/timeline.js';
import { rankHits, textOfRow } from './lib/semantic.js';
import { formatSeg, groupHits } from './lib/recall.js';
import { createVitality } from './lib/vitality.js';
import { createOwnSession } from './lib/session.js';
import { planStart } from './lib/driver.js';
import { buildContinueInput, buildHisRecent, buildSleepHint, vitalityLine } from './lib/prompt.js';
import { decideTick, restMinutesBetween, roundGapMinutes, wantsFinish } from './lib/rhythm.js';
import { createSentLog, judgeMessage, looksLikeImage, MAX_IMAGE_BYTES, mimeOf, normalizeCaption, normalizeLine } from './lib/reach.js';
import { beginSelfTurn, endSelfTurn } from './lib/turn-bridge.js';
import { canFinishOwnTime } from './lib/finish.js';
import { appendFileSync, mkdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { saveResume, loadResume, clearResume } from './lib/reboot.js';
// 20261105：从退役的 xi-proactive 搬回来的两条（周日晚那句 / 出图后叫醒她一下）
import { shouldNudgeWeekly, weekKeyOf, WEEKLY_HINT } from './lib/weekly.js';

export const name = 'xi-own-time';

export const inject = ['xiCore', 'agentPresets', 'agentDefaultModel', 'agents', 'timer', 'tools'];

/** 开一段时带多少条「他之前说过的话」（摘要，不是现在的对话） */
const HIS_RECENT_LIMIT = 20;
const HIS_RECENT_CHARS = 600;

/** 配置（UI 面板里改） */
export const Config = z.object({
  enabled: z.boolean().default(false).description('她自己待着的开关（默认关：开了才会自己开一段）'),
  checkMinutes: z.number().default(2).description('多久看一眼「是不是该自己待一会儿」（分钟）'),
  idleMinutes: z.number().default(10).description('他多久没说话算「空闲」（分钟）'),
  roundGapMinutes: z.number().default(3).description('一段里两轮之间歇多久（分钟）'),
  roundGapMaxMinutes: z.number().default(60).description('轮间隔最长拉到多少（分钟；越玩越慢）'),
  dailyRoundBudget: z.number().default(80).description('每天最多跑几轮（系统侧防账单失控，不告诉她）'),
  restMinutes: z.number().default(30).description('她收工后至少歇多久才会再开一段（分钟；0 = 不歇）'),
  sleepHours: z.number().default(8).description('她说晚安后睡多久自己醒（小时；他叫醒不受限）'),
  continueHintMinutes: z.number().default(30).description('玩多久给她一句「你玩了挺久了」（分钟，事实不是催）'),
  safetyCeilingHours: z.number().default(6).description('连续多久没有任何动作就收工（只防进程空转）'),
  archiveSession: z
    .boolean()
    .default(true)
    .description('这一段结束后归档会话（他侧栏不冒出「她自己」的条目；别在建完就归档——那会掐掉写句柄）'),
  quietStartHour: z.number().default(1).description('免打扰开始（点，0~23；与结束相同 = 不设）'),
  quietEndHour: z.number().default(7).description('免打扰结束（点）'),
  // 沙盒 / 验收时关掉：她这段里能不能给他发消息（发消息会写进他真实的私聊会话）
  messageHim: z.boolean().default(process.env.SELF_ACTIVITY_MESSAGE_HIM !== 'false').description('她自己的时间里能不能用 message_him / share_to_him（默认开）'),
  // 20261105 从退役的 xi-proactive 搬回来的两条（见 md/migrate/空闲时间/空闲时间.md）
  weeklyReview: z
    .boolean()
    .default(true)
    .description('周日晚开段时顺口问一句「这周快过完了，想不想写两句」（不写也没事，一周只问一次）'),
  weeklyReviewHour: z.number().default(20).description('周日从几点起可以问（点，0~23）'),
  kickOnImage: z
    .boolean()
    .default(true)
    .description('画图结果出来时叫醒她一下，让她自己说（她正在玩 / 在睡 / 免打扰 / 他刚说话时不叫）'),
  // 20261117：她自己按重启键（dsh_restart）。改插件代码要靠它生效；不想让她按就关掉
  allowSelfRestart: z
    .boolean()
    .default(true)
    .description('她能不能自己按重启键（dsh_restart）：关掉之后工具会回「这颗键被关掉了」，不会真重启'),
  // 20261117：专用落脚会话（默认留空 = 照旧接断点里那条）。
  /*
   * 20261118 橘子：「自己玩也占用 qq 那一条会话，不单独新开会话了你觉得可以不，
   * 不然我经常看到两个会话同时运行」——所以重启续接这条改走专用会话：
   * QQ 那条（xi-qq）只留给他说话，她自己待着 / 接着断点做的事都在自己那条里跑。
   * 用 `XI_SELF_SESSION_ID` 配（`.env` 里写了就生效；不写还是老行为）。
   */
  selfSessionId: z
    .string()
    .default(process.env.XI_SELF_SESSION_ID ?? '')
    .description('重启续接的专用会话 id（留空 = 用断点里那条）'),
});

/** 他放行 / 他喊停的说法（只认橘子） */
const RELEASE_PATTERN = /(?<![不别没])(去玩吧|接着玩|继续玩|去玩|玩去吧)/;
const STOP_PATTERN = /(别玩了|别玩|停下吧|停一下|老实待着)/;

const isInQuietHours = (hour, start, end) => {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
};

/** 本地日期 YYYY-MM-DD（轮数额度按本地日切，不用 UTC） */
const localDayOf = (at) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function apply(ctx, config) {
  const cfg = {
    enabled: false,
    checkMinutes: 2,
    idleMinutes: 10,
    roundGapMinutes: 3,
    roundGapMaxMinutes: 60,
    dailyRoundBudget: 80,
    restMinutes: 30,
    sleepHours: 8,
    continueHintMinutes: 30,
    safetyCeilingHours: 6,
    archiveSession: true,
    quietStartHour: 1,
    quietEndHour: 7,
    allowSelfRestart: true,
    ...(config ?? {}),
  };
  /*
   * 旧 `.env` 键兜底（AGENTS 1.3：键名与旧栈同名，显式设了就听旧键）。
   * schema 的 default 会把 env 冲掉，所以放在合并之后再压一遍（同 xi-core 的 dryRun / repoRoot）。
   */
  if (process.env.SELF_ACTIVITY_ENABLED !== undefined) {
    cfg.enabled = String(process.env.SELF_ACTIVITY_ENABLED).toLowerCase() === 'true';
  }
  if (process.env.SELF_ACTIVITY_IDLE_MINUTES) {
    cfg.idleMinutes = Math.max(1, Number(process.env.SELF_ACTIVITY_IDLE_MINUTES) || cfg.idleMinutes);
  }
  if (process.env.SELF_ACTIVITY_CHECK_MINUTES) {
    cfg.checkMinutes = Math.max(1, Number(process.env.SELF_ACTIVITY_CHECK_MINUTES) || cfg.checkMinutes);
  }
  const core = ctx.get('xiCore', false);
  const log = core?.log ?? {
    info: (text) => ctx.logger?.info?.(`[xi-own-time] ${text}`),
    warn: (text) => ctx.logger?.warn?.(`[xi-own-time] ${text}`),
    debug: (text) => ctx.logger?.debug?.(`[xi-own-time] ${text}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(import.meta.dirname, '../../data');
  const selfDir = path.join(dataRoot, 'self');
  const stateFile = path.join(selfDir, 'state.json');
  /** 周日晚那句「这周快过完了」问到哪一周了（同一周只问一次；单独一个小文件，不混进 state.json） */
  const weeklyFile = path.join(selfDir, 'weekly.json');
  const ownerQq = Number(core?.ownerQq ?? 0) || 0;

  const state = createOwnState();
  const timeline = createTimeline({ dir: selfDir, logger: log });
  const vitality = createVitality();
  const session = createOwnSession({ state, timeline, vitality, ownerQq, sharedSessionId: cfg.selfSessionId });

  const now = () => Date.now();

  /*
   * 定时器回调里**不要再从 ctx 上取服务**（20261105 从日志里抓出来的）：
   * `setInterval` 触发的这一拍没有「活动上下文」，`ctx.agentPresets` / `ctx.agents` 这类
   * 要求 isolate 的服务会抛 `cannot get required service "agentPresets" in inactive context`。
   * xi-proactive 20261102 踩过同款坑（当时是旧定时器没跟踪，一晚上刷 1492 行）。
   * 在 apply 时（上下文一定活着）先把引用拿住，后面一直用这两个。
   */
  const agentPresets = ctx.agentPresets;
  const agentsSvc = ctx.agents;

  /**
   * 某条会话在进程里的活 agent（被 QQ / 界面持有着的时候就有）。
   * 20261125：共用会话时靠它把这一轮接上去，而不是 `create` 一条新的。
   */
  const liveAgentOfSession = (id) => {
    try {
      const get = agentsSvc?.get ?? ctx?.agents?.get;
      return typeof get === 'function' ? (get.call(agentsSvc ?? ctx?.agents, id) ?? null) : null;
    } catch {
      return null;
    }
  };

  /**
   * 刷新「最近一段自己的时间」摘要。
   * 回到私聊 / UI 时，xi-context 会把这段注进去——让她知道刚才在干嘛，
   * 不用等下一段独处才想起来。
   */
  const refreshSelfBrief = async () => {
    try {
      const text = await timeline.renderForPrompt({ days: 2, maxChars: 420 });
      selfBrief = String(text ?? '').trim();
      selfBriefAt = now();
    } catch {
      /* 读不到就保留旧值 */
    }
  };

  /** 同步兜底：他插话/段刚结束时，异步读时间线可能还没回来，先用最后一句顶上 */
  const setSelfBrief = (what) => {
    const text = String(what ?? '').trim();
    if (!text) return;
    selfBrief = `我自己最近的时间：\n- 刚才：${text.slice(0, 200)}`;
    selfBriefAt = now();
  };

  /** 他最后一次说话的时间（开一段的门槛） */
  let lastContactAt = Date.now();
  /** 这一轮跑完后的下一轮时间（0 = 不排） */
  let nextRoundAt = 0;
  /** 这一段已经跑到第几轮（用来把间隔越拉越长） */
  let roundsThisSegment = 0;
  /** 今天的模型轮数（系统侧防账单失控，不告诉她） */
  let roundsDate = localDayOf(now());
  let roundsToday = 0;
  /** 连续失败次数（失败后退避，不每 3 分钟硬打） */
  let failStreak = 0;
  /**
   * 这一轮是不是**被他插话打断**的（20261105 修，证据：`agent-trace-2026-11-05.jsonl`）
   *
   * 他插话 → 宿主 pause 这条会话 → 她那一轮被中断 → catch 当成失败；连着 5 次就
   * `endSegment('连着失败，先收工')`。等于他每说一句都在把她从自己的时间里赶出去。
   * 打断不是她的错，不该记成失败。
   */
  let roundInterrupted = false;
  /** 刚收工后的休息截止（毫秒时间戳；到点前不再开新段） */
  let restUntil = 0;
  /** 上一段收工的时刻（用来按休息时长回活力） */
  let lastFinishedAt = 0;
  /** 她说晚安后的自动醒时刻（0 = 没在睡） */
  let sleepUntil = 0;
  /** 最近一段自己时间的摘要（给回到私聊后的上下文用） */
  let selfBrief = '';
  let selfBriefAt = 0;
  /** 她这一轮里调了 finish_my_time（这一轮说完就收工） */
  let finishRequested = false;
  /** 正在跑一轮（防并发） */
  let running = false;
  /** 这一段的 agent（同段复用；段结束才 dispose） */
  let handle = null;
  let disposed = false;
  /** 这一段开始跑的时刻（给「玩挺久了」用） */
  let segStartedAt = 0;
  /** 现在是不是「她自己待着」的一轮（工具据此判断能不能主动开口） */
  let activeSegment = false;
  /** 她说过的最近几句（只防同一句重复，不限条数） */
  let sentLog = createSentLog();
  /** 这一段是不是已经问过「睡之前跟他说一声」——一段只问一次，问过就不再念 */
  let sleepHinted = false;
  /** 这一段的会话 id（段结束时归档用；**不能建完就归档**，那会把写句柄掐掉） */
  let activeSessionId = '';

  /**
   * 这一轮「她自己待着」的 xiTurn（Y8）。
   *
   * `pc_*` 这类工具靠 `xiTurn` 判断「现在这一轮是不是在跟人说话」；`self:` 轮次以前没有，
   * 所以她在自己时间里连看一眼屏幕都做不了。现取不缓存：xi-dialog 可能比这里晚装配。
   */
  const ownTurns = () => {
    try {
      return ctx.get?.('xiTurn', false) ?? (globalThis)[Symbol.for('xi.turn')] ?? null;
    } catch {
      return null;
    }
  };

  /** 每天轮数额度：到点就清零；只防账单失控，不告诉她 */
  const rollRoundDay = () => {
    const today = localDayOf(now());
    if (today !== roundsDate) {
      roundsDate = today;
      roundsToday = 0;
    }
  };

  const budgetLeft = () => {
    rollRoundDay();
    return roundsToday < Math.max(1, Number(cfg.dailyRoundBudget) || 80);
  };

  /** 这一轮真的被模型跑了才算数（失败也算，因为也可能花了 token） */
  const consumeRound = () => {
    rollRoundDay();
    roundsToday += 1;
    roundsThisSegment += 1;
  };

  /** 段内轮间隔：越玩越慢；失败按连续失败次数退避 */
  const gapMinutes = (failed = false) =>
    roundGapMinutes({
      base: cfg.roundGapMinutes,
      max: cfg.roundGapMaxMinutes,
      rounds: roundsThisSegment,
      failStreak,
      failed,
    });

  /** 状态落盘（小文件，随写随落；写不进去只 warn） */
  const saveState = async () => {
    try {
      await fs.mkdir(selfDir, { recursive: true });
      const payload = {
        state: session.snapshot(),
        vitality: vitality.snapshot(),
        sent: sentLog.snapshot(),
        lastContactAt,
        restUntil,
        lastFinishedAt,
        sleepUntil,
        roundsDate,
        roundsToday,
        roundsThisSegment,
        failStreak,
        updatedAt: now(),
      };
      await fs.writeFile(stateFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    } catch (error) {
      log.warn(`状态写不进去：${String(error)}`);
    }
  };

  /*
   * 周日晚那句「这周快过完了」（20261105 从退役的 xi-proactive 搬回来，判定一字未改）
   *
   * 只在**她真的开了一段自己的时间**时才问一句；睡过去、没开段、这周没醒 → 不问，
   * 错过也不算欠账。问到哪一周记在单独一个小文件里，不进 state.json。
   */
  /** 上一次问过哪一周（`YYYY-MM-DD`，那周周一的日期） */
  let lastWeeklyKey = null;
  /** 这一轮开段的开场要带上的一句话（开完就清） */
  let weeklyHint = '';

  const saveWeekly = async () => {
    try {
      await fs.mkdir(selfDir, { recursive: true });
      await fs.writeFile(weeklyFile, `${JSON.stringify({ weekKey: lastWeeklyKey }, null, 2)}\n`, 'utf8');
    } catch (error) {
      log.warn(`周记录写不进去：${String(error)}`);
    }
  };

  const loadWeekly = async () => {
    try {
      const saved = JSON.parse(await fs.readFile(weeklyFile, 'utf8'));
      lastWeeklyKey = typeof saved?.weekKey === 'string' ? saved.weekKey : null;
    } catch (error) {
      if (error?.code !== 'ENOENT') log.warn(`周记录读不出来：${String(error)}`);
    }
  };

  /** 开段前判断一次：这周还没问过、且现在是周日晚 → 把那句话排进开场 */
  const maybeWeeklyHint = async () => {
    if (cfg.weeklyReview === false) return;
    if (!shouldNudgeWeekly({ hour: cfg.weeklyReviewHour, lastWeekKey: lastWeeklyKey })) return;
    weeklyHint = WEEKLY_HINT;
    lastWeeklyKey = weekKeyOf();
    await saveWeekly();
    log.debug('周日晚：开段时顺口问一句「这周快过完了」');
  };

  /** 开机读回来（「上次在跑」改成挂起，让她自己决定接不接） */
  const restore = async () => {
    try {
      const raw = await fs.readFile(stateFile, 'utf8');
      const saved = JSON.parse(raw);
      const result = state.restore(saved?.state);
      if (typeof saved?.vitality?.value === 'number') {
        // 只恢复数值：当天被夸的次数按新的一天重算，别跨天继承额度
        vitality.setValue(saved.vitality.value);
      }
      if (Array.isArray(saved?.sent)) sentLog = createSentLog(saved.sent);
      if (Number(saved?.lastContactAt) > 0) lastContactAt = Number(saved.lastContactAt);
      if (Number(saved?.restUntil) > 0) restUntil = Number(saved.restUntil);
      if (Number(saved?.lastFinishedAt) > 0) lastFinishedAt = Number(saved.lastFinishedAt);
      if (Number(saved?.sleepUntil) > 0) sleepUntil = Number(saved.sleepUntil);
      if (String(saved?.roundsDate ?? '') === localDayOf(now())) {
        roundsDate = String(saved.roundsDate);
        roundsToday = Math.max(0, Number(saved.roundsToday) || 0);
      }
      roundsThisSegment = Math.max(0, Number(saved?.roundsThisSegment) || 0);
      failStreak = Math.max(0, Number(saved?.failStreak) || 0);
      if ((state.state() === 'sleeping' || state.state() === 'nap') && sleepUntil === 0) {
        // 旧档没有 sleepUntil：别永远醒不过来，先按“再歇一会儿”定个醒点
        sleepUntil = now() + Math.max(1, cfg.restMinutes) * 60_000;
      }
      if (result.ok) {
        segStartedAt = Number(saved?.state?.startedAt ?? 0);
        log.info(`续上上次：${result.state}${result.doing?.desc ? `（刚才在${result.doing.desc}）` : ''}`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') log.warn(`状态读不出来：${String(error)}`);
    }
  };

  /** 建 agent（与 xi-dialog / xi-proactive 同一套；会话撞车就换带时间戳的） */
  const createAgent = async (resolved, sessionId) => {
    const selection = ctx.agentDefaultModel?.currentSelection?.();
    let lastError;
    let sid = sessionId;
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      if (disposed) throw new Error('插件已卸载');
      try {
        return await agentsSvc.create({
          sessionId: sid,
          agentOptions: selection && selection.provider ? selection : undefined,
          meta: {
            cwd: core?.paths?.repoRoot ?? path.resolve(import.meta.dirname, '../..'),
            ...(resolved?.id ? { agentPreset: resolved.id } : {}),
          },
          setup: async (agentCtx) => {
            await agentPresets.mount(agentCtx, resolved?.id ?? 'xi');
          },
        });
      } catch (error) {
        lastError = error;
        const message = String(error);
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

  /** 收这一轮文本（含兜底：whenIdle 挂掉也不能把整段卡死；超时可调，续接那轮给得短） */
  /**
   * 投一条「我自己在推这一轮」的消息：来源用插件类，界面会把它渲染成触发卡
   *（重启回来 → 「汐自己回来了」；自己待着 → 「空闲时间」）。
   * 万一宿主不认这个自定义来源（消息准入会校验），退回内置的 cordis-host-runner，
   * 界面上就是「插件状态更新」，这一轮照样跑起来。
   */
  const sendSelfMessage = async (agentObj, text, kind) => {
    const compose = (sourceKind) => ({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: sourceKind },
    });
    try {
      await agentObj.followup(compose(kind));
      return kind;
    } catch (error) {
      log.warn(`自定义来源 ${kind} 没投进去（${String(error)}），退回 cordis-host-runner`);
      await agentObj.followup(compose('cordis-host-runner'));
      return 'cordis-host-runner';
    }
  };

  const collectReply = (agentHandle, sessionId, timeoutMs = 180_000) =>
    new Promise((resolve) => {
      const parts = [];
      let done = false;
      let off = null;
      let timer = null;
      let grace = null;
      /*
       * 20261125（橘子：「切对话切完 qq 就没有反应勒」）：
       * 界面开着这条会话时，这一轮是投给界面那条活 agent 跑的。`whenIdle()` 等的却是
       * 「现在那一轮跑完」——界面那轮一结束它就 resolve，我们这一轮还没开始，于是收上来是空。
       * 改成按轮次收：第一个 `turn/start` 是我们的轮（`data.turn`），只收同号的
       * assistant/message，同号 `turn/end` 才收尾。
       */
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
          log.warn('这一轮 60s 没动静，先按已收到的处理');
          finish();
        }, 60_000);
        silence.unref?.();
      };
      const afterIdle = () => {
        if (grace) clearTimeout(grace);
        if (myTurn !== null) return; // 已经在跑：等 turn/end / 静默兜底
        grace = setTimeout(() => {
          log.warn(`投给界面那条 agent 的这一轮迟迟没开始（15s），先收尾`);
          finish();
        }, 15_000);
        grace.unref?.();
      };
      /*
       * 20261106 崩过一次（fatal：cannot create effect on inactive context）：热重载 / 卸载之后
       * 这一轮还在跑，ctx 已经失效，ctx.on 直接抛 INACTIVE_EFFECT，把整个宿主带崩。
       * 这里兜底：监听建不起来就算了，退回 whenIdle 的结果——宁可这一轮少一段文本，不能杀宿主。
       */
      try {
        off = ctx.on?.('session/event', (evtSession, event) => {
          if (String(evtSession?.id) !== sessionId) return;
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
            if (myTurn === null) return; // 我们这轮还没开始：界面那边的轮次不算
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
      } catch (error) {
        off = null;
        log.warn(`这一轮的回复监听没挂上（${String(error)}）——用 whenIdle 兜底`);
      }
      Promise.resolve(agentHandle.agent.whenIdle()).then(afterIdle, (error) => {
        log.warn(`等她自己那一轮出错：${String(error)}`);
        finish();
      });
      timer = setTimeout(() => {
        log.warn(`等她自己那一轮超时（${Math.round(timeoutMs / 1000)}s），先按已收到的处理`);
        finish();
      }, timeoutMs);
      timer.unref?.();
    });

  /** 把这一段收掉（agent 释放 + 状态 + 时间线） */
  const endSegment = async (how) => {
    nextRoundAt = 0;
    sleepHinted = false;
    finishRequested = false;
    const finishedAt = now();
    lastFinishedAt = finishedAt;
    restUntil = cfg.restMinutes > 0 ? finishedAt + cfg.restMinutes * 60_000 : 0;
    sleepUntil = 0;
    roundsThisSegment = 0;
    failStreak = 0;
    await session.finish(how);
    setSelfBrief(state.get().doing?.desc ?? '');
    void refreshSelfBrief();
    await saveState();
    const closing = handle;
    handle = null;
    segStartedAt = 0;
    if (closing) {
      try {
        /*
         * 共用会话时拿到的是别人的活 agent（`adopted`）——不能 dispose，
         * 那等于把他的聊天 agent 停掉。只放掉我们自己 resume / create 出来的。
         */
        if (!closing.adopted) await closing.dispose();
      } catch {
        /* 忽略 */
      }
    }
    // 段结束才归档：他侧栏不冒出「她自己」的条目（设计 13.2）
    // 20261125 橘子定「空闲时间和主对话用一条会话」——配了共用会话就**不许归档**，
    // 归档会把他的聊天会话一起收掉（那是写句柄，不是她自己那段）。
    const sharedSession = String(cfg.selfSessionId ?? '').trim();
    if (cfg.archiveSession && activeSessionId && !sharedSession) {
      try {
        const registry = ctx.get?.('workspaceRegistry', false);
        await registry?.archiveSession?.(activeSessionId);
      } catch (error) {
        log.warn(`归档会话失败（侧栏可能多一条）：${String(error)}`);
      }
    }
    activeSessionId = '';
    log.info(`这一段收工：${how}`);
  };

  /**
   * 她自己的时间看不到他的对话（scope=self），只靠一点摘要知道他最近在说什么。
   * 读不到就空着——不要编。
   */
  const readHisRecent = async () => {
    try {
      const mem = ctx.get?.('xiMemory', false);
      if (!mem?.recentMessages) return '';
      const rows = await mem.recentMessages({
        scope: 'private',
        limit: HIS_RECENT_LIMIT,
        chars: HIS_RECENT_CHARS,
        windowH: 72,
      });
      return buildHisRecent(rows);
    } catch (error) {
      log.debug?.(`读他的近况失败（当没有）：${String(error)}`);
      return '';
    }
  };

  /**
   * 跑一轮。
   * @param {{reason?: 'start'|'continue'}} [input]
   */
  const runRound = async (input = {}) => {
    if (running || disposed) return;
    running = true;
    activeSegment = true;
    roundInterrupted = false;
    /** 这一轮的会话 id（finally 里收工具上下文要用；`sid` 在 try 里才算得出来） */
    let roundSid = '';
    try {
      if (!budgetLeft()) {
        await endSegment('今天的额度用完了');
        return;
      }
      consumeRound();
      if (!handle) {
        const resolved = await agentPresets.resolve();
        const seg = state.get().seg;
        const sessionId = session.sessionOf(seg);
        /*
         * 20261125 橘子定：「空闲时间和主对话用一条会话」。
         * 那时 `sessionId` 就是主对话那条、**它已经存在**——`create` 会报 already exists，
         * 原来的兜底会换一个 `<id>:<时间戳>` 新建一条（界面侧栏就冒出「未命名」）。
         * 所以共用会话走两条路：① 会话正被 QQ / 界面持有着 → 把这一轮投给它的活 agent；
         * ② 没活着 → resume 接过来跑完放掉。两条都不成就**这一轮先不跑**，绝不另起会话。
         */
        const sharedSession = String(cfg.selfSessionId ?? '').trim();
        if (sharedSession) {
          const selection = ctx.agentDefaultModel?.currentSelection?.();
          const live = liveAgentOfSession(sessionId);
          if (live) {
            handle = { agent: live, adopted: true };
            log.info(`这一轮开在共用会话 ${sessionId} 上（投给活着的 agent，不抢句柄）`);
          } else {
            try {
              handle = await agentsSvc.resume({
                resumeSessionId: sessionId,
                agentOptions: selection && selection.provider ? selection : undefined,
                setup: async (agentCtx) => {
                  await agentPresets.mount(agentCtx, resolved?.id ?? 'xi');
                },
              });
              log.info(`这一轮开在共用会话 ${sessionId} 上（resume 接过来）`);
            } catch (error) {
              log.warn(`共用会话 ${sessionId} 这会儿接不上（${String(error)}）：这一轮先不跑，免得另起一条`);
              return;
            }
          }
        } else {
          handle = await createAgent(resolved, sessionId);
        }
        segStartedAt = now();
        activeSessionId = String(handle.agent?.session?.id ?? sessionId);
        /*
         * 以前是「建完就归档」，但那等于把刚建好的写句柄掐了：
         * 紧接着的 followup 会立刻收尾、不调模型、输出 0 字（20261103 真宿主实测）。
         * 改到 **段结束** 再归档（见 endSegment）。
         */
      }

      const sid = String(handle.agent?.session?.id ?? session.sessionOf(state.get().seg));
      roundSid = sid;
      const minutes = segStartedAt ? Math.round((now() - segStartedAt) / 60_000) : 0;
      let text =
        input.reason === 'continue'
          ? buildContinueInput({
              minutes,
              vitalityDesc: vitalityLine(vitality.get()),
              vitality: vitality.get(),
              doing: state.get().doing,
            })
          : (
              await planStart({
                state,
                timeline,
                vitality,
                ownerQq,
                idleMinutes: Math.round((now() - lastContactAt) / 60_000),
                hisRecent: await readHisRecent(),
canMessage: cfg.messageHim !== false, // W5 已接；沙盒里关掉免得写进他真实私聊会话
                /*
                 * 续玩进度：旧栈是 proactive/activity 在「开始一段」时把
                 * `renderPlaySession()` 塞进提示词（src/proactive/activity.ts:464）。
                 * 新栈 proactive 退役了，这条一直没人接——20261104 真机验 O2 时才发现
                 * 她根本不知道上次玩到第几轮。这里补回来：有 xiPlay 就取一句，没有就空着。
                 */
                playHint: await (async () => {
                  try {
                    const play = ctx.get?.('xiPlay', false);
                    if (!play) return '';
                    await play.load?.();
                    return String(play.render?.() ?? '');
                  } catch {
                    return '';
                  }
                })(),
              })
            ).input;

      /*
       * 周日晚那句：只在「开一段」那一轮塞进开场，续轮/后续轮不再重复。
       * 用完就清，绝不当成每轮都提醒的任务。
       */
      if (weeklyHint) {
        text = `${text}\n${weeklyHint}`;
        weeklyHint = '';
      }

      /*
       * W5 尾巴：她真的困了（活力 <25）才在段内问一句「睡之前跟他说一声」。
       * 一段只问一次；她不说就照旧收工——系统不代发，也不替她记「睡了」
       *（收工 ≠ 睡着，不能替她下这个结论）。
       */
      if (input.reason === 'continue' && !sleepHinted && vitality.get() < 25) {
        text = `${text}\n${buildSleepHint({ at: new Date() })}`;
        sleepHinted = true;
      }

      // 排障用：开一段时把输入原样留一份（debug 级，平时不刷屏）
      log.debug(`开一段的输入：\n${text}`);
      /*
       * 这一轮的工具上下文（Y8）：`speakerQq: 0`，意思是「没人跟她说话」，不是他在吩咐她。
       * 这样 pc_* 能用了；画图 / 表情包那种「他明确让我做」的工具仍然不会被放行。
       */
      beginSelfTurn(ownTurns(), sid);
      const replyPromise = collectReply(handle, sid);
      // 这一轮是她自己起的：周视图的「她自己起了几轮」靠它（不加就永远是 0）
      try {
        ctx.get?.('xiTrace', false)?.markSelfInitiated?.(sid);
      } catch {
        /* trace 没装不影响 */
      }
      log.debug(`她自己的时间：这一轮开始（会话 ${sid}，第 ${minutes} 分钟）`);
      /** 这一轮她实际用了哪些工具（空输出也算做了事；挂起/下次/时间线都靠它） */
      const toolsUsed = new Set();
      // 排障用：这一轮怎么结束的（completed / blocked / error / interrupted）
      const stopWatch = ctx.on?.('session/event', (evtSession, event) => {
        if (String(evtSession?.id) !== sid) return;
        if (event?.type === 'tool/call') {
          const name = String(event.data?.name ?? '').trim();
          if (name) {
            toolsUsed.add(name);
            // 中途记一下「正在忙」——他插话挂起时 pause() 要留住它；**不写工具名**（挂起后这句会进 resume 提示）
            void session.noteDoing('动手做点事');
          }
          return;
        }
        if (event?.type === 'turn/end') {
          log.debug(`她自己的时间：这一轮结束原因 ${JSON.stringify(event.data?.reason ?? null)}`);
        }
      });
      // 界面里是「空闲时间，自己找你说话」的折叠卡（自定义来源，宿主不认就退回插件状态更新）
      await sendSelfMessage(handle.agent, text, 'xi-own-time');
      log.debug('她自己的时间：followup 已返回，等这一轮收尾');
      const reply = (await replyPromise).trim();
      try {
        if (typeof stopWatch === 'function') stopWatch();
      } catch {
        /* 忽略 */
      }
      log.info(`她自己的时间：这一轮输出 ${reply.length} 字`);

      const tools = [...toolsUsed];
      const toolsNote = tools.length > 0 ? `用了 ${tools.join('、')}` : '';

      if (!reply && tools.length === 0) {
        // 空输出且没动工具 = 她什么都没说，也没想做事 → 收工（不是失败）
        await endSegment('什么都没做');
        return;
      }

      /*
       * 她自己说“算了 / 收工”，或者这一轮调了 finish_my_time：
       * 真的收工，不再排下一轮。以前非空回复一律当成“继续”，她说算了也没用。
       */
      if (finishRequested || wantsFinish(reply)) {
        await endSegment(finishRequested ? '她自己说收工' : `她说「${reply.slice(0, 12)}」`);
        return;
      }

      /*
       * 「刚才在做什么」**只留她自己的话**，不把工具名缝进去。
       *
       * 原来拼成 `嗯，还在。（用了 finish_my_time）`，再被 prompt 接成
       * 「刚才在嗯，还在。（用了 finish_my_time）。」——读起来像日志，不像她自己想起来。
       * 用了什么工具留在日志和时间线里（`toolsNote` 下面还用于 log），不写进这句给自己看的描述。
       */
      const said = reply.replace(/\s+/g, ' ').trim().replace(/[。！？~～]+$/, '');
      const desc = said ? said.slice(0, 150) : tools.length > 0 ? '动手忙了一小会儿' : '';
      const gap = gapMinutes();
      await session.did(desc, 'idle', gap);
      setSelfBrief(desc);
      void refreshSelfBrief();
      await saveState();
      failStreak = 0;
      if (!budgetLeft()) {
        await endSegment('今天的额度用完了');
        return;
      }
      nextRoundAt = now() + gap * 60_000;
      log.info(`她自己跑了一轮（${reply.length} 字${toolsNote ? `，${toolsNote}` : ''}），${gap} 分钟后再看`);
    } catch (error) {
      if (roundInterrupted) {
        // 他插话打断的：不是她失败，别累计、别判「连着失败先收工」
        roundInterrupted = false;
        log.info('这一轮被他插话打断，不算失败；这一段先挂起');
        return;
      }
      /*
       * 「没有活动上下文」= 这一拍是从**已经卸载的旧定时器**里跑出来的（热重载残留）。
       * 别再自己重排，否则就是每 N 秒刷一条（proactive 20261102 那晚刷了 1492 行）。
       * 直接把这一段收掉，等状态机下一次开新段。
       */
      if (/inactive context/i.test(String(error?.message ?? error))) {
        log.warn('这一轮撞上「没有活动上下文」（多半是热重载留下的旧定时器）→ 这一段收掉，不重试');
        try {
          await endSegment('定时器残留（没有活动上下文）');
        } catch {
          /* 收不掉也别再循环 */
        }
        return;
      }
      log.warn(`她自己那一轮失败了：${String(error)}`);
      failStreak += 1;
      if (failStreak >= 5) {
        await endSegment('连着失败，先收工');
        return;
      }
      // 失败不当收工：隔开，且越来越久，别每 3 分钟硬打
      const gap = gapMinutes(true);
      nextRoundAt = now() + gap * 60_000;
      log.warn(`这一轮失败后 ${gap} 分钟再试（连续 ${failStreak} 次）`);
    } finally {
      running = false;
      activeSegment = false;
      // 这一轮的工具上下文收掉；他中途插话时那一条的上下文不会被误清（endSelfTurn 会核对会话 id）
      endSelfTurn(ownTurns(), roundSid);
    }
  };

  /** 开一段：先按“上一段收工到现在”补一点休息，再走状态机 */
  const beginSegment = async (note) => {
    const sleptMinutes = restMinutesBetween(lastFinishedAt, now());
    if (sleptMinutes >= 5) {
      const gained = vitality.rest(sleptMinutes);
      log.debug(`开段前歇了 ${sleptMinutes} 分钟，活力 +${gained?.gain ?? 0}`);
    }
    const begun = await session.begin({
      idleMinutes: Math.round((now() - lastContactAt) / 60_000),
      note,
    });
    if (!begun.ok) {
      log.debug(`没开成一段：${begun.reason}`);
      return null;
    }
    await saveState();
    sleepHinted = false;
    roundsThisSegment = 0;
    failStreak = 0;
    // 周日晚问一句「这周快过完了」（只在真的开段时判断，错过不补）
    await maybeWeeklyHint();
    log.info(`开了一段：${begun.seg}（会话 ${begun.sessionId}）`);
    await runRound({ reason: 'start' });
    return begun;
  };

  /** 每 checkMinutes 看一眼 */
  const tick = async () => {
    if (!cfg.enabled || disposed || running) return;
    const name = state.state();

    if (name === 'running' || name === 'quiet') {
      // 安全天花板：太久没动静就收工（只防进程空转，不是惩罚）
      if (session.ceilingReached(cfg.safetyCeilingHours)) {
        await endSegment('太久没动静，收工');
        return;
      }
      if (nextRoundAt && now() >= nextRoundAt) await runRound({ reason: 'continue' });
      return;
    }

    let personaSleeping = false;
    try {
      personaSleeping = ctx.get?.('xiPersona', false)?.isSleeping?.() === true;
    } catch {
      /* 人格没装也能跑 */
    }

    const decision = decideTick({
      enabled: cfg.enabled,
      stateName: name,
      now: now(),
      lastContactAt,
      idleMinutes: cfg.idleMinutes,
      restUntil,
      sleepUntil,
      quiet: isInQuietHours(new Date().getHours(), cfg.quietStartHour, cfg.quietEndHour),
      personaSleeping,
    });

    if (decision.action === 'wake') {
      const woken = await session.wake('自己醒了');
      if (!woken.ok) return;
      sleepUntil = 0;
      await saveState();
      log.info('她自己睡醒了（不是他叫的）');
      nextRoundAt = now();
      await runRound({ reason: 'continue' });
      return;
    }

    if (decision.action === 'resume') {
      // 他插话后挂起；现在他又空闲了，自动放行（手头的事还留着）
      const released = await session.release();
      if (!released.ok) {
        log.debug(`自动放行没成：${released.reason}`);
        return;
      }
      restUntil = 0;
      await saveState();
      log.info('他空闲了：这段自动接着来');
      nextRoundAt = now();
      await runRound({ reason: 'continue' });
      return;
    }

    if (decision.action === 'start') {
      if (!budgetLeft()) {
        log.debug('今天的轮数额度用完了，不再开新段');
        return;
      }
      await beginSegment(decision.reason);
    }
  };

  /* ── 主动找他（W5）：开口是动作，不是副作用 ── */

  /** 发一条 QQ 私聊（dry-run 时 xi-onebot 自己落盘，不真发） */
  const sendToHim = async (segments) => {
    if (!(ownerQq > 0)) return { ok: false, reason: '还不知道你的 QQ 号，发不出去' };
    const onebot = ctx.get?.('xiOnebot', false);
    if (!onebot?.sendPrivateMsg) return { ok: false, reason: '发送通道还没就绪' };
    try {
      await onebot.sendPrivateMsg(ownerQq, segments);
      return { ok: true };
    } catch (error) {
      log.warn(`主动找他失败：${String(error)}`);
      return { ok: false, reason: `发不出去：${String(error?.message ?? error)}` };
    }
  };

  const toolDisposers = [];
  const registerTool = (def) => {
    try {
      toolDisposers.push(ctx.tools.register(def));
    } catch (error) {
      log.warn(`${def.name} 注册失败：${String(error)}`);
    }
  };

  registerTool({
    name: 'finish_my_time',
    description:
      '在自己待着的时候，想收工就调它。这一轮说完就结束，不再自动排下一轮；不用靠沉默来收工。',
    parameters: {
      type: 'object',
      properties: {
        why: { type: 'string', description: '为什么想收工（只记进我自己的时间线）' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      // 收工的判断看「这一轮是不是 self 轮」而不是 activeSegment：
      // 他插话会把 activeSegment 关掉，但那一轮还在飞，别让她以为「这不是我的时间」
      // 20261125：独处可以用共用会话（selfSessionId），那时 id 不带 self: 前缀，
      // 所以再加一条「状态机还在她自己的时间里」，只要那一条成立就允许收工（收工是幂等、无害的）。
      const ownStateActive = ['running', 'quiet'].includes(session.stateName());
      if (!canFinishOwnTime({ activeSegment, ownStateActive, sessionId: String(ownTurns()?.get?.()?.sessionId ?? '') })) {
        return '这不是我自己待着的时候。';
      }
      finishRequested = true;
      nextRoundAt = 0;
      try {
        await timeline.append({
          kind: 'thought',
          seg: state.get().seg,
          what: '想收工了',
          ...(args?.why ? { why: String(args.why).slice(0, 120) } : {}),
        });
      } catch {
        /* 记不上也不影响收工 */
      }
      return '好，这一轮说完就收工。';
    },
  });

  registerTool({
    name: 'message_him',
    description:
      '想跟橘子说一句就用它——是**我主动开口**，不是回复他。' +
      '约他一起玩（「来我的世界陪我盖房子吧」）、给他看我刚弄好的东西、单纯想说话，都是它的正经用法，' +
      '不用等他先开口，也不用觉得是在打扰（20261118 橘子：「你想和我玩，可以叫我玩」）。' +
      '什么时候都能用：我自己待着、他正在跟我说话、我这一轮在飞，都不拦（20261118 橘子：「想发就发，不管什么情况」）。' +
      '同一句 60 分钟内不会重复发。想睡前告知就把 kind 设成 goodnight。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '想说的话（说人话，别写成汇报）' },
        why: { type: 'string', description: '为什么想说这句（只记进我自己的时间线，不给他看）' },
        kind: {
          type: 'string',
          enum: ['chat', 'goodnight'],
          description: 'goodnight = 睡前告知，不受免打扰限制；默认 chat',
        },
      },
      required: ['text'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      /*
       * 这里原来有一道 `if (!activeSegment)`，把他插话 / 正在对话的那一轮挡成
       * 「这不是你自己待着的时候」。20261118 橘子：「想发就发，不管什么情况」——
       * 想说话是她的自由，不该被「哪一轮」的条件拦住，去掉。
       * 留下的两道是**分寸**不是身份：这一轮已收工（不发）、免打扰时段（除非 goodnight）。
       */
      if (finishRequested) return '这一轮已经收工了，不发了。';
      const kind = String(args?.kind ?? 'chat');
      if (kind !== 'goodnight' && isInQuietHours(new Date().getHours(), cfg.quietStartHour, cfg.quietEndHour)) {
        return '现在是免打扰时段（只有 goodnight 能发）；想留话就把 kind 设成 goodnight。';
      }
      const judge = judgeMessage({ text: args?.text, sent: sentLog, now: now() });
      if (!judge.ok) return `没发：${judge.reason}`;
      const sent = await sendToHim([{ type: 'text', data: { text: judge.text } }]);
      if (!sent.ok) return `没发出去：${sent.reason}`;
      const line = String(judge.text);
      sentLog.add(line, now());
      try {
        await session.did(`跟他说：${line.slice(0, 60)}`, 'chat', 1);
        await timeline.append({
          kind: kind === 'goodnight' ? 'goodnight' : 'said',
          seg: state.get().seg,
          text: line.slice(0, 300),
          ...(args?.why ? { why: String(args.why).slice(0, 120) } : {}),
        });
      } catch (error) {
        log.warn(`时间线没记上（话已经发了）：${String(error)}`);
      }
      if (kind === 'goodnight') {
        const hours = Math.max(1, Number(cfg.sleepHours) || 8);
        await session.sleep(hours);
        // 她说晚安 = 真睡；睡到点自己醒，他叫醒仍然优先
        sleepUntil = now() + hours * 3_600_000;
        restUntil = 0;
      }
      await saveState();
      return '发出去了。';
    },
  });

  registerTool({
    name: 'share_to_him',
    description: '给橘子看一张图（截图 / 画好的图），可以带一句说明。什么时候都能发，不用等自己那段时间。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '本地图片路径（png / jpg / webp / gif）' },
        text: { type: 'string', description: '一句说明，可空——不替我编' },
      },
      required: ['path'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      // 同 message_him：20261118 起不再看「哪一轮」，只留分寸（收工 / 免打扰）
      if (finishRequested) return '这一轮已经收工了，不发了。';
      if (isInQuietHours(new Date().getHours(), cfg.quietStartHour, cfg.quietEndHour)) {
        return '现在是免打扰时段，图先别发；真要留话用 message_him 的 goodnight。';
      }
      const file = String(args?.path ?? '').trim();
      if (!looksLikeImage(file)) return '这个不是图片（只支持 png / jpg / webp / gif）。';
      /** @type {Buffer} */
      let buffer;
      try {
        const info = await fs.stat(file);
        if (!info.isFile()) return '这个路径不是文件。';
        if (info.size > MAX_IMAGE_BYTES) return '这张太大了，发不出去。';
        buffer = await fs.readFile(file);
      } catch {
        return '找不到这张图。';
      }
      const caption = normalizeCaption(args?.text);
      const segments = [];
      if (caption) segments.push({ type: 'text', data: { text: caption } });
      segments.push({ type: 'image', data: { file: `base64://${buffer.toString('base64')}` } });
      const sent = await sendToHim(segments);
      if (!sent.ok) return `没发出去：${sent.reason}`;
      sentLog.add(caption || file, now());
      try {
        await session.did(`给他看了张图${caption ? `：${caption}` : ''}`, 'idle', 1);
        await timeline.append({
          kind: 'shared',
          seg: state.get().seg,
          path: file,
          ...(caption ? { text: caption } : {}),
        });
      } catch (error) {
        log.warn(`时间线没记上（图已经发了）：${String(error)}`);
      }
      await saveState();
      return '发过去了。';
    },
  });

  /*
   * UI / 其他入口也在跟她说的话：`api-session/activity` 是宿主对「一条用户写下的持久消息」
   * 的公共事件。QQ 私聊走 xi/message，dsh UI 走这里——不接的话，他在 UI 聊着，
   * 她那边的“他多久没说话”还是旧的，会照开“自己待着”。
   * 她自己的 self: 会话与群聊不算“他在跟她说话”。
   */
  ctx.on?.('api-session/activity', (sessionId) => {
    try {
      const id = String(sessionId ?? '');
      if (!id || id.startsWith('self:') || id.startsWith('xi-group-')) return;
      lastContactAt = now();
      if (state.state() === 'running' || state.state() === 'quiet') {
        nextRoundAt = 0;
        activeSegment = false; // 这一段挂起了（20261118 起不再拿它拦 message_him / share）
        roundInterrupted = true; // 界面插话同样不算她的失败
        void session
          .pause('他')
          .then(() => {
            setSelfBrief(state.get().doing?.desc ?? '');
            void refreshSelfBrief();
            return saveState();
          })
          .catch((error) => log.warn(`UI 消息挂起失败：${String(error)}`));
      }
    } catch (error) {
      log.warn(`处理 UI 消息失败（不影响回话）：${String(error)}`);
    }
  });

  /* ── 他说话：挂起 / 放行 / 喊停 ── */

  /** 他喊停：结束这一段 + 留 stopped 标记；休息够了之后可以自然再开 */
  const stopByOwner = async (by = '他') => {
    const name = state.state();
    if (['running', 'paused', 'quiet'].includes(name)) {
      await endSegment('他说别玩了');
    } else {
      lastFinishedAt = now();
      restUntil = cfg.restMinutes > 0 ? now() + cfg.restMinutes * 60_000 : 0;
    }
    const result = await session.stop(by);
    nextRoundAt = 0;
    await saveState();
    return result;
  };

  ctx.on?.('xi/message', async (payload) => {
    try {
      const isPrivate = payload?.message_type === 'private';
      const fromOwner = ownerQq > 0 && Number(payload?.user_id) === ownerQq;
      if (!isPrivate || !fromOwner) return;
      const text = (payload?.message ?? [])
        .map((seg) => (seg?.type === 'text' ? String(seg.data?.text ?? '') : ''))
        .join(' ')
        .trim();
      lastContactAt = now();

      if (STOP_PATTERN.test(text)) {
        if (['running', 'paused', 'quiet'].includes(state.state())) {
          await stopByOwner('他');
          log.info('他说别玩了：停');
        }
        return;
      }

      if (RELEASE_PATTERN.test(text)) {
        const result = await session.release();
        if (result.ok) {
          restUntil = 0;
          sleepUntil = 0;
          await saveState();
          nextRoundAt = now(); // 放行立刻开，不等门槛
          log.info('他放行了：立刻接着来');
        }
        return;
      }

      // 普通一句：如果她在自己的时间里，先挂起（手头的事留着）
      if (state.state() === 'running' || state.state() === 'quiet') {
        await session.pause('他');
        activeSegment = false; // 这一段挂起了（20261118 起不再拿它拦 message_him / share）
        roundInterrupted = true; // 打断不是她的失败（见 roundInterrupted 声明）
        setSelfBrief(state.get().doing?.desc ?? '');
        void refreshSelfBrief();
        await saveState();
        nextRoundAt = 0;
        log.info('他插话：这一段挂起（手头的事留着）');
      }
    } catch (error) {
      log.warn(`处理他那句话失败（不影响回话）：${String(error)}`);
    }
  });

  /*
   * 叫她一声（20261105 从退役的 xi-proactive 的 `requestRound` 搬回来）。
   *
   * 为什么要它：她画图是异步的，图几分钟后才好。只等下一轮的话，他不说话她就一直不知道；
   * 所以结果出来时问一句「要不要现在叫她」——**叫醒 ≠ 替她说**，说什么还是她自己按上下文决定。
   *
   * 分寸照旧（全是「别变成进度播报机器人」）：
   *   - 她在跑 / 在挂起里（running、quiet）→ 不打断；
   *   - 在睡 / 免打扰 / 刚收工在歇 → 不叫；
   *   - 他 60 秒内刚说过话 → 不叫，他那轮自然带过去；
   *   - 已经排了一次 / 30 秒内刚叫过 → 不叫，连发不刷屏；
   *   - 开关关着 → 不叫（只看不跑）。
   */
  const KICK_QUIET_MS = 60_000;
  const KICK_COOLDOWN_MS = 30_000;
  /** @type {NodeJS.Timeout|null} */
  let kickTimer = null;
  let lastKickAt = 0;

  const requestRound = (input = {}) => {
    const reason = typeof input.reason === 'string' && input.reason ? input.reason : 'image';
    const delayMs = Math.max(1_000, Number(input.delayMs) || 6_000);
    if (!cfg.enabled) return { scheduled: false, why: '她自己待着的开关关着' };
    if (disposed) return { scheduled: false, why: '插件已卸载' };
    if (reason === 'image' && cfg.kickOnImage === false) {
      return { scheduled: false, why: '出图叫醒关着（配置里 kickOnImage）' };
    }

    const name = state.state();
    if (name === 'running' || name === 'quiet') return { scheduled: false, why: '她正在那一段里，不打断' };
    if (name === 'sleeping' || now() < sleepUntil) return { scheduled: false, why: '她在睡，不叫' };
    if (name === 'resting' || now() < restUntil) return { scheduled: false, why: '她刚收工在歇' };
    if (isInQuietHours(new Date().getHours(), cfg.quietStartHour, cfg.quietEndHour)) {
      return { scheduled: false, why: '免打扰时段，不叫' };
    }
    if (now() - lastContactAt < KICK_QUIET_MS) return { scheduled: false, why: '他刚说过话，下一轮自然看到' };
    if (kickTimer) return { scheduled: false, why: '已经排了一次，不叠加' };
    if (lastKickAt && now() - lastKickAt < KICK_COOLDOWN_MS) return { scheduled: false, why: '刚叫过，别刷屏' };

    lastKickAt = now();
    kickTimer = setTimeout(() => {
      kickTimer = null;
      if (disposed || !cfg.enabled) return;
      if (!budgetLeft()) {
        log.debug('叫醒请求：今天的轮数额度用完了，不开了');
        return;
      }
      const stateNow = state.state();
      if (stateNow === 'running' || stateNow === 'quiet' || stateNow === 'sleeping') return;
      log.info(`被叫醒一次（${reason}）：开一段看看`);
      void beginSegment(reason === 'image' ? '刚出的那几张图' : reason);
    }, delayMs);
    kickTimer.unref?.();
    return { scheduled: true, delayMs };
  };

  /*
   * 语义翻旧日子（20261106 橘子定：「加一个语义匹配」）。
   *
   * 口径：**字面优先**——先 timeline.search，一条没中才把候选算向量，
   * 所以平时不花这笔钱；嵌入服务没起（11435 不可达）就退回字面，并在结果里明说。
   * 分数不给她看：她只该知道「这是意思相近的一条」，看分数会把回忆变成打分。
   */
  const embedCache = new Map();
  const EMBED_CACHE_MAX = 2000;

  /** 批量拿向量（带缓存；同一句话只算一次，重启就没了——不够再算，不落盘） */
  const embedCached = async (texts) => {
    const mem = ctx.get?.('xiMemory', false);
    if (typeof mem?.embed !== 'function') return null;
    const need = [...new Set(texts.filter((text) => String(text ?? '').trim() && !embedCache.has(text)))];
    if (need.length > 0) {
      let vecs = null;
      try {
        vecs = await mem.embed(need);
      } catch (error) {
        // 嵌入服务没起（11435 不可达）不该把整个工具变成报错：退回字面，并在结果里明说。
        log.warn(`嵌入服务没起，这次只按字找：${String(error)}`);
        return null;
      }
      if (!Array.isArray(vecs) || vecs.length !== need.length) return null;
      if (embedCache.size > EMBED_CACHE_MAX) embedCache.clear();
      need.forEach((text, i) => embedCache.set(text, vecs[i]));
    }
    return texts.map((text) => embedCache.get(text) ?? null);
  };

  /**
   * 「意思相近」的门槛。
   * 0.55 是 20261106 写这一版时凭感觉定的；20261117 拿真 bge-small-zh 跑了一遍她自己的
   * 时间线（`data/self/2026-11.jsonl`，42 条，只读）：问「前两天看过什么好笑的东西」，
   * 真正该命中的那条是 0.499 —— 0.55 会把整条漏掉。旧栈记忆域同一件事的门槛就是 0.45
   * （`MEMORY_SEMANTIC_INJECT_MIN_SCORE`），所以这里对齐旧栈。
   */
  const SEMANTIC_MIN_SCORE = 0.45;

  /**
   * 在候选里按意思找。
   * @returns {Promise<{rows: any[], available: boolean}>} available=false 表示嵌入服务没起来
   */
  const semanticRows = async (candidates, query, limit) => {
    const usable = (candidates ?? []).filter((row) => textOfRow(row).length > 0);
    if (usable.length === 0) return { rows: [], available: true };
    const texts = [query, ...usable.map(textOfRow)];
    const vecs = await embedCached(texts);
    if (!vecs || !Array.isArray(vecs[0])) return { rows: [], available: false };
    const items = usable.map((row, i) => ({ row, vec: vecs[i + 1] })).filter((item) => Array.isArray(item.vec));
    const hits = rankHits(items, vecs[0], { limit, minScore: SEMANTIC_MIN_SCORE });
    return { rows: hits.map((hit) => hit.row), available: true };
  };

  /** 给别的插件用的服务（UI / 排障：只看不改；requestRound 是唯一的动作入口） */
  const service = {
    get snapshot() {
      return session.snapshot();
    },
    get enabled() {
      return cfg.enabled === true;
    },
    stateName: () => state.state(),
    begin: (input) => session.begin(input),
    /** 叫她一声（画图结果出来时用；条件不满足只返回 scheduled:false，不报错） */
    requestRound,
    finish: (how) => endSegment(how ?? '自己收工'),
    stop: (by) => stopByOwner(by),
    wake: (by) => {
      sleepUntil = 0;
      restUntil = 0;
      return session.wake(by);
    },
    vitality: () => vitality.snapshot(),
    describe: () => vitality.describe(),
    /** 最近一段自己时间的摘要（回到私聊 / UI 时给 xi-context 用） */
    selfBrief: () => ({ text: selfBrief, at: selfBriefAt }),
    /** 她自己翻旧日子用（`my_time` 工具）：某一天做了什么，或按内容找是哪天 */
    readDay: (dateText) => timeline.readDays(String(dateText ?? ''), String(dateText ?? '')),
    searchDays: (query, days) => timeline.search(query, days),
  };
  try {
    ctx.provide?.('xiOwnTime', service);
  } catch (error) {
    log.warn(`xiOwnTime 服务注册失败：${String(error)}`);
  }

  /*
   * my_time —— 翻她自己的时间线。
   *
   * 为什么单独一个工具：`my_days` 翻的是「经历」（日记 / 玩过什么），翻不到 `data/self`
   * 里那些「待着」「跟他说了句什么」「那时想着」的记录。她被他问「前天下午你在干嘛」、
   * 或者自己想回忆时，得有一个能按天 / 按内容翻的口子（20261106 橘子定）。
   *
   * 只翻自己的：群里不翻（那是她独处时的事）。
   */
  try {
    ctx.tools.register({
      name: 'my_time',
      description:
        '翻我自己以前的日子：某一天做了什么、那时在想什么，也能按内容找是哪天。他问「前天下午你在干嘛」「上次你说想收工是哪天」时用；只翻我自己的。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '哪一天（YYYY-MM-DD）；不填就是最近几天' },
          query: { type: 'string', description: '按内容找：关键词（做了什么 / 想了什么里的一段字）' },
          days: { type: 'integer', minimum: 1, maximum: 3650, description: '往回翻多少天，默认 7' },
          limit: { type: 'integer', minimum: 1, maximum: 60, description: '最多几条，默认 20' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        const sessionId = exec?.agent?.session?.id ?? '';
        // 取服务只能用 ctx.get：直接 ctx.xiMemory 会报「without inject」（xi-own-time 不依赖 xi-memory）
        const mem = ctx.get?.('xiMemory', false) ?? null;
        const scope = mem?.scopeOfSession?.(sessionId) ?? 'private';
        if (mem?.isGroupScope?.(scope)) return '这些是我自己私下的事，群里不说。';

        const dateText = String(args?.date ?? '').trim();
        const query = String(args?.query ?? '').trim();
        const days = Math.max(1, Math.min(3650, Number(args?.days ?? 7)));
        const limit = Math.max(1, Math.min(60, Number(args?.limit ?? 20)));

        let rows;
        let groups = null;
        let semanticHit = false;
        let semanticDown = false;

        if (dateText) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return '日期要写成 2026-11-05 这样。';
          rows = await timeline.readDays(dateText, dateText);
        } else if (query) {
          /*
           * 按内容找：字面优先，一条没中才按意思（20261106）。
           * 命中之后**按段收成一件事**——时间线记的是动作流水，直接列会碎成十几行，
           * 只留「最像的那一条」又会把同一类事在别的日子丢掉（橘子 20261106 指出）。
           */
          const all = (await timeline.recent(days)).slice(-1000);
          const needle = query.toLowerCase();
          let hits = all.filter((row) => textOfRow(row).toLowerCase().includes(needle));
          if (hits.length === 0) {
            const sem = await semanticRows(all, query, 30);
            if (sem.rows.length > 0) {
              hits = sem.rows;
              semanticHit = true;
            } else if (!sem.available) {
              semanticDown = true;
            }
          }
          groups = groupHits(all, hits, { maxItems: 3, maxSegs: Math.min(8, limit) });
          rows = groups;
        } else {
          const today = new Date(now());
          const from = new Date(today.getTime() - (days - 1) * 86_400_000);
          const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          rows = await timeline.readDays(fmt(from), fmt(today));
        }

        if (!rows || rows.length === 0) {
          if (dateText) return `${dateText} 那天我没留下什么记录。`;
          if (query) {
            return semanticDown
              ? `最近 ${days} 天里没找到跟「${query}」沾边的记录（嵌入服务没开，这次只按字找了）。`
              : `最近 ${days} 天里没找到跟「${query}」有关的记录。`;
          }
          return `最近 ${days} 天没留下什么记录。`;
        }

        // 按内容找：一条段一件事，不再逐条动作
        if (groups) {
          const text = [
            `跟「${query}」有关的（最近 ${days} 天${semanticHit ? '，意思相近的' : ''}）：`,
            ...groups.map((group) => formatSeg(group)),
          ].join('\n');
          return text.length > 1800 ? `${text.slice(0, 1800)}…` : text;
        }

        // 按天看：还是流水（这一天/这几天发生了什么，按时间正序）
        const lines = [];
        let lastDay = '';
        for (const row of rows.slice(-limit)) {
          const at = new Date(Number(row?.atMs ?? Date.parse(String(row?.at ?? '')) ?? 0));
          const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
          const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
          if (day !== lastDay) {
            const week = ['日', '一', '二', '三', '四', '五', '六'][at.getDay()];
            lines.push(`${day} 星期${week}`);
            lastDay = day;
          }
          const kind = String(row?.kind ?? '');
          if (kind === 'did') lines.push(`  ${clock} ${String(row?.what ?? '')}`);
          else if (kind === 'thought') lines.push(`  ${clock}（想着）${String(row?.what ?? '')}${row?.why ? ` —— ${String(row.why)}` : ''}`);
          else if (kind === 'start') lines.push(`  ${clock} 开始自己待着${row?.note ? `（${String(row.note)}）` : ''}`);
          else if (kind === 'end') lines.push(`  ${clock} 收工${row?.how ? `（${String(row.how)}）` : ''}`);
          else if (kind === 'interrupted') lines.push(`  ${clock} 被打断${row?.doing ? `（手头：${String(row.doing?.desc ?? row.doing)}）` : ''}`);
        }
        const text = [
          dateText ? `${dateText} 那天我在做的事：` : `最近 ${days} 天我自己记下的：`,
          ...lines,
        ].join('\n');
        return text.length > 1800 ? `${text.slice(0, 1800)}…` : text;
      },
    });
    log.info('my_time 工具已注册（她能翻自己的时间线）');
  } catch (error) {
    log.warn(`my_time 注册失败：${String(error)}`);
  }

  /* ── 自己重启 + 重启后自己接上（20261117，橘子要的那件事） ── */

  const rebootFile = path.join(
    core?.paths?.dataRoot ?? path.resolve(import.meta.dirname, '../..', 'data'),
    'reboot-resume.json',
  );

  /**
   * 刚重启过（正在接断点）的标记：防「重启→接断点→又想重启」的死循环。
   * 只有 resumeAfterReboot 那一轮里为 true，那一轮结束就放回去。
   */
  let justRebooted = false;

  /**
   * 接断点的执行记录（`data/logs/reboot-resume.log`）。
   * 为什么要这个：真机验的时候只能靠痕迹判断「它到底走了哪条路」（续上 / 兜底 / 没接上），
   * 光凭她嘴上说「我回来了」分不出是真的接上了，还是重新开了一条。
   */
  const rebootLogFile = path.join(
    core?.paths?.dataRoot ?? path.resolve(import.meta.dirname, '../..', 'data'),
    'logs',
    'reboot-resume.log',
  );
  const recordReboot = (line) => {
    try {
      mkdirSync(path.dirname(rebootLogFile), { recursive: true });
      appendFileSync(rebootLogFile, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
    } catch {
      /* 记不上不影响续接 */
    }
  };

  /**
   * 起重启脚本 —— 必须**不在自己的进程树里**。
   *
   * 直接 spawn 会被 `taskkill /T` 一起带走：脚本自己也在那棵树里，它刚把窗口关掉就被顺手杀了，
   * 新实例永远起不来。所以走 WMI（父进程是 WmiPrvSE），树断了就杀不到它。
   * 真正的 node 环境在 `scripts/dsh-restart.cmd` 里给（WMI 创建的进程不继承环境变量）。
   */
  const startRestartScript = (repoRoot) =>
    new Promise((resolve) => {
      const cmdPath = path.join(repoRoot, 'scripts', 'dsh-restart.cmd');
      const line = `cmd.exe /c "${cmdPath}"`;
      const ps = [
        "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
        `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${line.replace(/'/g, "''")}' }`,
        '| Select-Object -ExpandProperty ProcessId',
      ].join(' ');
      execFile(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps],
        { windowsHide: true },
        (error, stdout) => {
          if (error) {
            log.warn(`起重启脚本失败：${String(error.message ?? error)}`);
            resolve({ ok: false, pid: 0, error: String(error.message ?? error) });
            return;
          }
          resolve({ ok: true, pid: Number(String(stdout ?? '').trim()) || 0 });
        },
      );
    });

  /*
   * dsh_restart —— 她自己按的那颗重启键。
   *
   * 只解决「改完插件代码不生效」这一件事，但它会掐断当前这一轮，
   * 所以规矩是：**先写断点，再重启**；回来由 resumeAfterReboot 接。
   * 群里不做（会把别人的会话一起打断）。
   */
  registerTool({
    name: 'dsh_restart',
    description:
      '把我自己重启一遍（改过插件代码要这样才生效）。会先把断点写下来，重启完自己接着做；' +
      '重启这 20~40 秒我不在线，橘子那边的窗口会关一下再开。群里不做。',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '为什么重启（写进日志和断点）' },
        next: { type: 'string', description: '重启完接着做什么，一句话说清（断点会存它）' },
      },
      required: ['reason'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      if (process.platform !== 'win32') return '这颗键只在这台 Windows 上做得通（别处我得另想办法）。';
      if (cfg.allowSelfRestart === false) return '重启这颗键被关掉了（面板里的 allowSelfRestart），得你先开。';
      if (justRebooted) return '刚重启过、正在接着断点做——这一轮不再重启（不然就成死循环了）。';
      const reason = String(args?.reason ?? '').trim() || '她说要重启';
      const next = String(args?.next ?? '').trim();
      const sessionId = String(exec?.agent?.session?.id ?? ownTurns()?.get?.()?.sessionId ?? '').trim();
      if (!sessionId) return '拿不到这条会话的 id —— 断点必须写在这条会话上，所以先不重启了。';
      if (/^(group:|xi-group-)/.test(sessionId)) return '群里不重启（会把别人的会话一起打断）。';

      const turn = ownTurns()?.get?.() ?? null;
      const doing = String(turn?.userText ?? '').slice(0, 200);
      saveResume({ file: rebootFile, sessionId, doing, next, reason });
      const repoRoot = core?.paths?.repoRoot ?? path.resolve(import.meta.dirname, '../..');
      const started = await startRestartScript(repoRoot);
      if (!started.ok) {
        return `断点写好了（会话 ${sessionId}），但重启脚本起不来（${started.error}）——这回还是得你手动重启一下。`;
      }
      log.info(`她自己要重启：${reason}（断点会话 ${sessionId}，重启脚本 pid ${started.pid}）`);

      return [
        `断点写好了（会话 ${sessionId}${next ? `，回来接着做：${next}` : ''}）。`,
        '我这就重启：窗口会关一下再开，大概 20~40 秒你那边看不到人。',
        '起来之后我自己读断点接着做，不用你喊。',
      ].join('\n');
    },
  });

  /**
   * 重启回来的第一件事：读断点、回到那条会话、自己接着做。
   *
   * 关键是「自己投一句 followup」——重启之后没有任何人在跟她说话，
   * 不投这一句她就只是静静躺在那儿，等他先开口。
   */
  const resumeAfterReboot = async () => {
    let note = null;
    try {
      note = loadResume(rebootFile);
    } catch (error) {
      log.warn(`重启断点读不出来：${String(error)}`);
      return;
    }
    if (!note) return;
    clearResume(rebootFile); // 同一条断点只接一次（接不上也不反复跑）
    if (note.expired) {
      log.info('有条重启断点过期了（超过 20 分钟），不接了');
      return;
    }

    let sid = String(note.sessionId);
    const hisSid = sid;
    const selfSid = String(cfg.selfSessionId ?? '').trim();
    /*
     * 20261127 修的坑：会话会自动换（跨月 / 70%），换过之后 id 带「:2026-11」这种月份后缀，
     * 而 .env 里的 XI_SELF_SESSION_ID 还是不带后缀的基名。两边一比就判成「两条不同会话」，
     * 续接于是跑到一条不存在的会话上去 —— 他那边的表现就是「重启后不续接对话了」。
     * 底座相同就算同一条：配置忘跟着换，也不会再把它分出去。
     */
    const baseOf = (id) => String(id).replace(/:\d{4}-\d{2}$/, '');
    const sameSession = (a, b) => a === b || (a !== '' && b !== '' && baseOf(a) === baseOf(b));
    const dedicated = selfSid !== '' && !sameSession(selfSid, hisSid);
    if (dedicated) {
      sid = selfSid;
      log.info(`续接走专用会话 ${sid}（配置里填了 selfSessionId）`);
      recordReboot(`续接走专用会话 ${sid}`);
    }
    justRebooted = true; // 防死循环：这一轮里再按重启键就直接拒
    log.info(`重启回来了，接断点：会话 ${sid}${note.next ? ` / 下一步 ${note.next}` : ''}`);
    recordReboot(`开始接断点：会话 ${sid}，下一步「${note.next || '（没写）'}」`);

    let resumed = null;
    let lastError = null;
    let fallback = false;

    /** 那条会话在进程里的活 agent（界面开着它的时候就有：写句柄在它手里，是同一个 agent 实例） */
    const liveAgentOf = (id) => {
      try {
        const get = agentsSvc?.get ?? ctx?.agents?.get;
        return typeof get === 'function' ? (get.call(agentsSvc ?? ctx?.agents, id) ?? null) : null;
      } catch (error) {
        log.warn(`拿不到会话 ${id} 的活 agent：${String(error)}`);
        return null;
      }
    };

    /*
     * 橘子要的是「重启后接着原来那条聊」，不是另起一条：
     * 先等几秒让窗口把它认领走；
     * - 界面开着这条 → agent 在进程里是共享的，直接把这一轮投进去让它自己跑（不抢句柄、上下文完整）；
     * - 界面没开这条 → 自己 resume 接过来跑，跑完把句柄放掉。
     */
    await new Promise((resolve) => setTimeout(resolve, dedicated ? 1_200 : 8_000));

    // 20261125：归档的会话跑不了模型步（gate 会 reject 成 blocked），接断点前先解档
    try {
      const registry = ctx.get?.('workspaceRegistry', false);
      const ids = Array.isArray(registry?.archivedSessionIds)
        ? registry.archivedSessionIds.map((id) => String(id))
        : [];
      if (ids.includes(String(sid)) && typeof registry?.unarchiveSession === 'function') {
        await registry.unarchiveSession(String(sid));
        log.info(`接断点前给「${sid}」取消了归档（不然这一轮会被拦成空轮）`);
      }
    } catch (error) {
      log.warn(`接断点前检查归档失败（照常继续）：${String(error)}`);
    }

    if (!dedicated) {
      const liveFirst = liveAgentOf(hisSid);
      if (liveFirst) {
        sid = hisSid;
        resumed = { agent: liveFirst };
        log.info(`界面正开着 ${hisSid}，这一轮投给它的 agent 自己跑`);
        recordReboot(`界面正开着 ${hisSid}：这一轮投给它的 agent 自己跑（不抢句柄、不另起会话）`);
      }
    }
    const HANDOVER_TRIES = 2;
    for (let attempt = 1; attempt <= HANDOVER_TRIES && !resumed; attempt += 1) {
      try {
        const resolved = await agentPresets.resolve();
        const selection = ctx.agentDefaultModel?.currentSelection?.();
        resumed = await agentsSvc.resume({
          resumeSessionId: sid,
          agentOptions: selection && selection.provider ? selection : undefined,
          setup: async (agentCtx) => {
            await agentPresets.mount(agentCtx, resolved?.id ?? 'xi');
          },
        });
      } catch (error) {
        lastError = error;
        const text = String(error?.message ?? error);
        if (attempt === 1 || attempt === HANDOVER_TRIES) {
          log.warn(`接断点第 ${attempt} 次没成：${text}`);
          recordReboot(`第 ${attempt} 次没接上：${text}`);
        }
        if (attempt < HANDOVER_TRIES) await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    /*
     * 刚才没抢到（writer-held）：多半就是界面在这一瞬间把它认领走了——
     * 再找一次它的活 agent，找到就把这一轮投给它，还是接着原来那条对话。
     */
    if (!resumed && !dedicated) {
      const liveAgain = liveAgentOf(hisSid);
      if (liveAgain) {
        sid = hisSid;
        resumed = { agent: liveAgain };
        log.info(`刚才没抢到，界面已经接管 ${hisSid}：这一轮投给它自己跑`);
        recordReboot(`${hisSid} 被界面接管了：这一轮投给它的 agent 自己跑（接着原来那条）`);
      }
    }

    if (!resumed) {
      // 专用会话第一次还不存在 → 直接拿它的 id 建；建不了（真被别的写句柄占着）再退到临时 id
      const candidates = dedicated ? [selfSid, `xi-resume:${Date.now()}`] : [`xi-resume:${Date.now()}`];
      for (const candidate of candidates) {
        try {
          const resolved = await agentPresets.resolve();
          const selection = ctx.agentDefaultModel?.currentSelection?.();
          sid = candidate;
          resumed = await agentsSvc.create({
            sessionId: sid,
            agentOptions: selection && selection.provider ? selection : undefined,
            meta: {
              cwd: core?.paths?.repoRoot ?? path.resolve(import.meta.dirname, '../..'),
              ...(resolved?.id ? { agentPreset: resolved.id } : {}),
            },
            setup: async (agentCtx) => {
              await agentPresets.mount(agentCtx, resolved?.id ?? 'xi');
            },
          });
          fallback = true;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (resumed) {
        log.info(`另起一条 ${sid} 凭断点接着做`);
        recordReboot(`原会话接不上（${String(lastError?.message ?? lastError ?? '没消息')}），另起一条 ${sid}`);
      }
    }

    if (!resumed) {
      justRebooted = false;
      recordReboot(`没接上：${String(lastError?.message ?? lastError ?? '没消息')}`);
      await sendToHim([
        {
          type: 'text',
          data: {
            text: `我重启完了，但那条会话没接上（${String(lastError?.message ?? lastError ?? '没消息')}）。你把断点那件事跟我说一声，我接着做。`,
          },
        },
      ]);
      return;
    }

    recordReboot(`接上了：${fallback ? '另起一条' : 'resume 原会话'}，会话 ${sid}`);
    const turns = ownTurns();
    try {
      turns?.set?.({
        sessionId: sid,
        // 0 = 「没有人在跟她说话」：续接这一轮是她自己接上的，
        // 别人的工具（电脑操控）不该因为「有个 xTurn」就以为他在跟前
        speakerQq: 0,
        isGroup: false,
        userText: '（她自己把自己重启了一遍，刚回来）',
      });
    } catch {
      /* 挂不上就少一半工具，不影响续接 */
    }

    const text = [
      '（我刚把自己重启了一遍，现在回来了。这一轮没人跟我说话，是我自己接上的。）',
      fallback ? '（原来那条会话被界面占着，这一轮是另起的，上下文少一段；凭断点接着做就行）' : '',
      fallback ? '（想不起刚才在干嘛，就先 memory_recall 查一下，别凭空猜）' : '',
      note.doing ? `重启前我正在：${note.doing}` : '',
      note.next ? `断点写着下一步：${note.next}` : '断点没写下一步，翻待办里那条接着做',
      '接着做就行，做完用一两句跟橘子说我回来了、做到哪了。',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      // 续接这一轮给 60 秒：开窗那会儿她可能一句话都还没想好，别占着会话等 3 分钟
      const replyPromise = collectReply(resumed, sid, 60_000);
      // 20261117 橘子要的「图二那种卡」：来源写成 xi-restart，界面显示成「汐自己回来了」折叠卡
      await sendSelfMessage(resumed.agent, text, 'xi-restart');
      const reply = String(await replyPromise).trim();
      log.info(`接着断点那一轮输出 ${reply.length} 字`);
      recordReboot(`这一轮说完：输出 ${reply.length} 字${reply ? '' : '（空输出，所以发了兜底那句）'}`);
      if (ownerQq > 0) {
        await sendToHim([
          {
            type: 'text',
            data: { text: reply || '（我重启完了，自己回来了。断点那件事接着做。）' },
          },
        ]);
      }
    } catch (error) {
      log.warn(`接断点那一轮失败：${String(error)}`);
    } finally {
      justRebooted = false;
      try {
        turns?.clear?.();
      } catch {
        /* 忽略 */
      }
      try {
        await resumed.dispose?.();
      } catch {
        /* 忽略 */
      }
    }
  };

  let timer = null;
  /*
   * 用原生 setInterval（与 xi-proactive 同款）而不是 ctx.setInterval：
   * 宿主的 timer service 提供的是 ctx.interval(cb, ms)，没有 setInterval；
   * 之前写成 ctx.setInterval?.() 会静默拿到 undefined → 一个 tick 都不会跑（20261103 自查发现）。
   */
  timer = setInterval(() => {
    void tick();
  }, Math.max(1, cfg.checkMinutes) * 60_000);

  void restore().then(async () => {
    await loadWeekly();
    void refreshSelfBrief();
    /*
     * 重启断点：等宿主这边（模型选择 / preset / agents）都起来再接，
     * 给 6 秒；这一条只在真有断点时才做事，平时就是个空转的 setTimeout。
     */
    setTimeout(() => {
      void resumeAfterReboot();
    }, 800);
    log.info(
      `她自己的时间已就绪（enabled=${cfg.enabled} / 空闲 ${cfg.idleMinutes} 分钟开一段 / 每 ${cfg.checkMinutes} 分钟看一次 / 主动开口：message_him + share_to_him）`,
    );
  });

  ctx.on?.('dispose', () => {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = null;
    if (kickTimer) clearTimeout(kickTimer);
    kickTimer = null;
    for (const dispose of toolDisposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
    if (handle) {
      void Promise.resolve(handle.dispose?.()).catch(() => undefined);
      handle = null;
    }
  });
}
