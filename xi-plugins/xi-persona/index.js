// @ts-check
/**
 * xi-persona —— 汐的心情（第一批：情绪核心状态机 + 每轮注入「当前心情」）。
 *
 * 从旧栈 `src/persona/mood.ts` / `mood-words.ts` / `emotion.ts` 等价搬迁。
 * 第二批再补：群聊入账、睡眠联动、心情时间线、失败主动开口（failure/confide）、独处、群语气。
 *
 * 设计口径（源码注释原话）：
 *   - 数值永远不给模型看，只映射成「精神十足」「蔫蔫的」人话；
 *   - 一件事不该让她翻天（单次情绪 ±10 内、情绪事件 ±2~4）；
 *   - 不给她「改自己心情」的工具（防情感勒索）；
 *   - 心情没开时静默跳过，不成为业务前提。
 */
import { isMineAgent } from '../xi-shared/mine.js';

/** 这些段只属于汐自己：子智能体（standard preset）拿到的是空串，段会被组装丢掉。 */
const minePromptContext = (ctx, options) => ctx.systemPrompt.context({
  ...options,
  text: (context) => {
    if (!isMineAgent(context)) return '';
    return typeof options.text === 'function' ? options.text(context) : options.text;
  },
});
import z from '@deepseek-ai/schemastery';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MoodService } from './lib/mood.js';
import { MoodLog } from './lib/mood-log.js';
import { createAloneService } from './lib/alone.js';
import { isOwnerTalking } from './lib/interaction.js';
import { createOwnerBusyService, detectOwnerBusyCommand } from './lib/owner-busy.js';
import { createSleepService } from './lib/sleep.js';
import { buildMoodContext } from './lib/recollection.js';
import { FailureVoice } from './lib/failure.js';
import { ConfideVoice } from './lib/confide.js';
import { GroupToneJudge } from './lib/group-tone.js';
import { detectReactions } from './lib/signals.js';
import { readableReason, wordOfEnergy, wordOfValence } from './lib/mood-words.js';

export const name = 'xi-persona';

/** 配置 schema：dsh UI 插件配置表单 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('心情系统总开关（关掉后语气不随心情变）'),
  sleepMaxMinutes: z.number().default(600).description('她一觉最多睡多久（分钟，默认 10 小时）'),
  sleepEnabled: z.boolean().default(true).description('允许她主动睡一觉（睡着时普通消息只落库不回复）'),
});

export const inject = ['xiCore', 'systemPrompt', 'tools'];

/** 情绪事件 → 情绪价（从 emotion.ts：win/lose/warm，刻意小幅度） */
const EMOTION_IMPACT = { win: 3, lose: -4, warm: 2 };

const HERE = path.dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  enabled: true,
  stateFile: 'data/persona/mood.json',
  energyBaseline: 60,
  energyHalfLifeHours: 6,
  valenceHalfLifeHours: 4,
  lonelyAfterHours: 3,
  lonelyEnergyPerHour: 6,
  lonelyValencePerHour: 4,
  interactionEnergyGain: 8,
  interactionValenceGain: 6,
  praiseValenceGain: 12,
  forcedEnergyHit: -20,
  forcedValenceHit: -16,
  forcedSulkHit: 30,
  failureValenceHit: -10,
  sulkHit: 40,
  sulkHalfLifeHours: 8,
  distressHalfLifeHours: 12,
  distressDragAbove: 30,
  distressValenceDrag: 1,
  distressEnergyDrag: 1.5,
  quietStartHour: 23,
  quietEndHour: 8,
  comfortDistressRelief: 20,
  ownerForcedDistress: 8,
  distressMax: 100,
  /** 心情上下文排序（低于记忆的 500，让「状态」在「记忆」之前？还是之后？——放 400，靠前） */
  contextOrder: 400,
};

/** 极简 .env 读取（宿主 cwd 不是仓库根） */
function readEnvFile(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      out[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  } catch {
    /* 没有 .env 就用默认值 */
  }
  return out;
}

function envNum(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function envList(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function apply(ctx, config) {
  const core = ctx.xiCore;
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-persona] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-persona] ${t}`),
  };

  const repoRoot = core?.paths?.repoRoot ?? path.resolve(HERE, '../..');
  const env = readEnvFile(path.join(repoRoot, '.env'));
  const rawStateFile = env.PERSONA_MOOD_STATE_FILE || DEFAULTS.stateFile;

  const settings = {
    enabled: env.PERSONA_MOOD_ENABLED ? env.PERSONA_MOOD_ENABLED !== 'false' : DEFAULTS.enabled,
    stateFile: path.isAbsolute(rawStateFile) ? rawStateFile : path.join(repoRoot, rawStateFile),
    energyBaseline: envNum(env, 'PERSONA_MOOD_ENERGY_BASELINE', DEFAULTS.energyBaseline),
    energyHalfLifeHours: envNum(env, 'PERSONA_MOOD_ENERGY_HALFLIFE_HOURS', DEFAULTS.energyHalfLifeHours),
    valenceHalfLifeHours: envNum(env, 'PERSONA_MOOD_VALENCE_HALFLIFE_HOURS', DEFAULTS.valenceHalfLifeHours),
    lonelyAfterHours: envNum(env, 'PERSONA_MOOD_LONELY_AFTER_HOURS', DEFAULTS.lonelyAfterHours),
    lonelyEnergyPerHour: envNum(env, 'PERSONA_MOOD_LONELY_ENERGY_PER_HOUR', DEFAULTS.lonelyEnergyPerHour),
    lonelyValencePerHour: envNum(env, 'PERSONA_MOOD_LONELY_VALENCE_PER_HOUR', DEFAULTS.lonelyValencePerHour),
    interactionEnergyGain: envNum(env, 'PERSONA_MOOD_INTERACTION_ENERGY_GAIN', DEFAULTS.interactionEnergyGain),
    interactionValenceGain: envNum(env, 'PERSONA_MOOD_INTERACTION_VALENCE_GAIN', DEFAULTS.interactionValenceGain),
    praiseValenceGain: envNum(env, 'PERSONA_MOOD_PRAISE_VALENCE_GAIN', DEFAULTS.praiseValenceGain),
    forcedEnergyHit: envNum(env, 'PERSONA_MOOD_FORCED_ENERGY_HIT', DEFAULTS.forcedEnergyHit),
    forcedValenceHit: envNum(env, 'PERSONA_MOOD_FORCED_VALENCE_HIT', DEFAULTS.forcedValenceHit),
    forcedSulkHit: envNum(env, 'PERSONA_MOOD_FORCED_SULK_HIT', DEFAULTS.forcedSulkHit),
    failureValenceHit: envNum(env, 'PERSONA_MOOD_FAILURE_VALENCE_HIT', DEFAULTS.failureValenceHit),
    sulkHit: envNum(env, 'PERSONA_MOOD_SULK_HIT', DEFAULTS.sulkHit),
    sulkHalfLifeHours: envNum(env, 'PERSONA_MOOD_SULK_HALFLIFE_HOURS', DEFAULTS.sulkHalfLifeHours),
    distressHalfLifeHours: envNum(env, 'PERSONA_MOOD_DISTRESS_HALFLIFE_HOURS', DEFAULTS.distressHalfLifeHours),
    distressDragAbove: envNum(env, 'PERSONA_MOOD_DISTRESS_DRAG_ABOVE', DEFAULTS.distressDragAbove),
    distressValenceDrag: envNum(env, 'PERSONA_MOOD_DISTRESS_VALENCE_DRAG', DEFAULTS.distressValenceDrag),
    distressEnergyDrag: envNum(env, 'PERSONA_MOOD_DISTRESS_ENERGY_DRAG', DEFAULTS.distressEnergyDrag),
    quietStartHour: Math.min(23, Math.max(0, envNum(env, 'PERSONA_MOOD_QUIET_START', DEFAULTS.quietStartHour))),
    quietEndHour: Math.min(23, Math.max(0, envNum(env, 'PERSONA_MOOD_QUIET_END', DEFAULTS.quietEndHour))),
    comfortDistressRelief: envNum(env, 'PERSONA_MOOD_COMFORT_DISTRESS_RELIEF', DEFAULTS.comfortDistressRelief),
    ownerForcedDistress: envNum(env, 'PERSONA_MOOD_OWNER_FORCED_DISTRESS', DEFAULTS.ownerForcedDistress),
    distressMax: envNum(env, 'PERSONA_MOOD_DISTRESS_MAX', DEFAULTS.distressMax),
    // 群聊入账强度（GROUP_SELF 5.4）
    groupHostileDistress: envNum(env, 'PERSONA_MOOD_GROUP_HOSTILE_DISTRESS', 12),
    groupHostileValence: envNum(env, 'PERSONA_MOOD_GROUP_HOSTILE_VALENCE', -4),
    groupColdDistress: envNum(env, 'PERSONA_MOOD_GROUP_COLD_DISTRESS', 6),
    groupColdValence: envNum(env, 'PERSONA_MOOD_GROUP_COLD_VALENCE', -2),
    groupIgnoredDistress: envNum(env, 'PERSONA_MOOD_GROUP_IGNORED_DISTRESS', 6),
    sadNewsDistress: envNum(env, 'PERSONA_MOOD_SAD_NEWS_DISTRESS', 10),
    groupPraiseDistress: envNum(env, 'PERSONA_MOOD_GROUP_PRAISE_DISTRESS', -8),
    groupPraiseValence: envNum(env, 'PERSONA_MOOD_GROUP_PRAISE_VALENCE', 6),
    groupReplyDistress: envNum(env, 'PERSONA_MOOD_GROUP_REPLY_DISTRESS', -4),
    groupReplyValence: envNum(env, 'PERSONA_MOOD_GROUP_REPLY_VALENCE', 3),
    groupChatDistress: envNum(env, 'PERSONA_MOOD_GROUP_CHAT_DISTRESS', -3),
    groupChatValence: envNum(env, 'PERSONA_MOOD_GROUP_CHAT_VALENCE', 2),
    ...(config ?? {}),
  };

  // 独处 + 「他说在忙」：这两个状态先建好，才能注入 mood 的「不算被冷落」判定
  const aloneFile = config?.aloneFile ?? path.join(repoRoot, 'data/persona/alone.json');
  const busyFile = config?.busyFile ?? path.join(repoRoot, 'data/owner-busy.json');
  const alone = createAloneService(path.isAbsolute(aloneFile) ? aloneFile : path.join(repoRoot, aloneFile), log);
  const ownerBusy = createOwnerBusyService(path.isAbsolute(busyFile) ? busyFile : path.join(repoRoot, busyFile), log);
  const sleepFile = config?.sleepFile ?? path.join(repoRoot, 'data/sleep.json');
  const sleep = createSleepService(path.isAbsolute(sleepFile) ? sleepFile : path.join(repoRoot, sleepFile), log);

  // 心情时间线：只落盘不参与计算，供回忆检索（「那天她什么心情」）
  const moodLogDir = config?.moodLogDir ?? path.join(repoRoot, 'data/persona/mood-log');
  const moodLog = new MoodLog(
    {
      enabled: true,
      dir: path.isAbsolute(moodLogDir) ? moodLogDir : path.join(repoRoot, moodLogDir),
      mergeMinutes: config?.moodLogMergeMinutes ?? 10,
      maxRead: 500,
    },
    log,
  );

  const mood = new MoodService(settings, {
    logger: log,
    log: moodLog,
    isSleeping: (now) => sleep.isSleeping(now),
    isAlone: (at) => alone.isAlone(at),
    isOwnerBusy: () => ownerBusy.isOwnerBusy(),
    group: {
      factor: envNum(env, 'GROUP_MOOD_FACTOR', 0.5),
      dailyCapNeg: envNum(env, 'GROUP_MOOD_DAILY_CAP_NEG', 20),
      dailyCapPos: envNum(env, 'GROUP_MOOD_DAILY_CAP_POS', 15),
    },
    // 心情跨过阈值时叫一声：让 xi-proactive 决定要不要「她自己醒一下」
    onShift: (payload) => {
      try {
        ctx.emit?.('xi/mood-shift', payload);
      } catch {
        /* 没有监听者就算了 */
      }
    },
  });

  /*
   * 他说话就算互动（20261105 21:23 橘子拍板：「界面里聊天也算跟你说话」）。
   *
   * 原状：只有 xi-dialog 在「QQ 私聊真回了一句」时才调 noteInteraction，
   * 于是在 dsh 界面里聊，她这边心情一点都不动——`data/persona/mood.json`
   * 从 11/4 19:33 起就没再写过。这里统一在 persona 听一轮的开头，
   * 两个入口（QQ 私聊 / 界面会话）都覆盖，xi-dialog 那边就不再重复调。
   *
   * 不算「他跟我说话」的：群聊（可能是群友）、self（她自己的时间）、子 agent 会话。
   */
  ctx.on?.('session/event', (session, event) => {
    try {
      if (!isOwnerTalking(session?.id, event?.type, session?.meta)) return;
      mood.noteInteraction();
    } catch (err) {
      log.warn(`记互动失败：${String(err)}`);
    }
  });

  // 群聊语气判定器：调模型（只收 text-delta）；没 llm 时 judge 会静默返回 null
  const callModel = async (messages) => {
    const llm = ctx.get?.('llm', false);
    if (!llm?.stream) throw new Error('没有 llm 服务');
    const selection = ctx.get?.('agentDefaultModel', false)?.currentSelection?.() ?? {};
    const provider = selection.provider || 'deepseek-account';
    const model = selection.model || 'deepseek-flash';
    let out = '';
    for await (const chunk of llm.stream({ provider, model, messages })) {
      if (chunk?.type === 'text-delta' && chunk?.text) out += chunk.text;
    }
    return out;
  };
  const groupTone = new GroupToneJudge({ callModel, logger: log });

  /** 情绪事件（代码识别的大事件）：win/lose/warm */
  const emitEmotion = (event) => {
    const delta = EMOTION_IMPACT[event?.kind];
    if (delta === undefined) return;
    mood.noteImpact(delta, event?.detail ? `${event.kind}：${event.detail}` : event.kind);
  };

  /** 直接给分值（Laya 打分用），与 emitEmotion 同一条路 */
  const emitImpact = (score, detail) => {
    mood.noteImpact(score, detail ?? '');
  };

  // ── 失败主动汇报 + 倾诉：她私聊找橘子（有 onebot 才启用） ──
  // 归属只有一个出口：xi-core 的 ownerQq（没有 .env 了，别再各读各的）
  const ownerQq = Number(core?.ownerQq ?? 0) || Number(env.OWNER_QQ || 0) || 0;
  const send = async (qq, text) => {
    const onebot = ctx.get?.('xiOnebot', false);
    if (!onebot?.sendPrivateMsg) throw new Error('没有 onebot');
    await onebot.sendPrivateMsg(qq, [{ type: 'text', data: { text } }]);
  };

  const failureConfig = {
    enabled: env.PERSONA_FAILURE_NOTIFY_ENABLED ? env.PERSONA_FAILURE_NOTIFY_ENABLED !== 'false' : true,
    cooldownMs: envNum(env, 'PERSONA_FAILURE_NOTIFY_COOLDOWN_MINUTES', 30) * 60_000,
    maxPerHour: Math.max(0, envNum(env, 'PERSONA_FAILURE_NOTIFY_MAX_PER_HOUR', 0)),
    components: new Set(
      envList(env, 'PERSONA_FAILURE_NOTIFY_COMPONENTS', [
        'agent', 'tools', 'proactive', 'phone', 'pc', 'image', 'skill', 'voice', 'dsh', 'video',
        'memory', 'onebot', 'minecraft', 'spire', 'stardew', 'selfupdate',
      ]),
    ),
  };
  const confideConfig = {
    confideEnabled: env.GROUP_CONFIDE_ENABLED ? env.GROUP_CONFIDE_ENABLED !== 'false' : true,
    confideThreshold: envNum(env, 'GROUP_CONFIDE_THRESHOLD', 50),
    confideCooldownMs: envNum(env, 'GROUP_CONFIDE_COOLDOWN_MINUTES', 120) * 60_000,
    confideMaxPerHour: envNum(env, 'GROUP_CONFIDE_MAX_PER_HOUR', 2),
  };

  const failure = new FailureVoice({ ownerQq, config: failureConfig, logger: log, mood, send });
  const confide = new ConfideVoice({
    ownerQq,
    config: confideConfig,
    logger: log,
    mood,
    send,
    quietStartHour: settings.quietStartHour,
    quietEndHour: settings.quietEndHour,
  });

  // 错误旁听者：xi-observe 每次 reportError 都会发 xi/error，这里让她决定要不要主动报失败。
  // 旁听者绝不能抛、绝不能等（照旧栈 setErrorListener 的约定）
  ctx.on?.('xi/error', (payload) => {
    try {
      failure.notify(payload);
    } catch {
      /* 上报流程不能被旁听者打断 */
    }
  });

  /**
   * 结算「刚醒」：睡够 30 分钟给一点正向情绪（≥2 小时 +2），一天最多一次。
   * 自然醒和叫醒都走这里；不做的话，睡一觉和没睡对她没有任何区别。
   */
  const settleWake = () => {
    try {
      sleep.isSleeping(); // 到点会自然醒，并留下「刚醒」记号
      const report = sleep.takeWakeReport();
      if (!report || report.minutes < 30) return;
      if (!sleep.claimWakeEmotion()) return;
      mood.noteImpact(report.minutes >= 120 ? 2 : 1, `睡了一觉（${report.minutes} 分钟）`);
    } catch {
      /* 结算失败不影响别的 */
    }
  };

  const service = {
    mood,
    /** 心情读盘完成没（`xi-dialog` 冷启动时等它，避免头几轮没有心情） */
    get ready() {
      return mood.ready === true;
    },
    emitEmotion,
    emitImpact,
    describe: () => mood.describe(),
    describeForGroup: () => mood.describeForGroup(),
    snapshot: () => mood.snapshot(),

    /*
     * 情绪触发点（不是工具，只给 xi-dialog 这类「她正在经历一轮对话」的地方调）：
     *   observeMessage：从他的话里听出 硬逼 / 夸 / 要睡了 / 哄，并记进心情；
     *   noteInteraction：这一轮聊成了 → 活力与情绪回暖（被冷落的反面）。
     */
    observeMessage: (text) => {
      const signals = detectReactions(text);
      if (signals.forced) mood.noteForced(String(text ?? '').slice(0, 30));
      else if (signals.praise) mood.notePraise();

      if (signals.sleepClaim) mood.noteSleepClaim();
      else if (signals.comfort) mood.noteComfort(signals.comfort);
      else mood.noteActivityAfterSleepClaim();

      return { forced: signals.forced };
    },
    noteInteraction: () => mood.noteInteraction(),
    notePraise: () => mood.notePraise(),
    noteForced: (reason) => mood.noteForced(reason),
    /** 她自己说「难受」时用（feel_upset 工具）；与 notePraise 对称的一个口子 */
    noteDistress: (delta, reason) => mood.noteDistress(delta, reason),
    // 独处
    isAlone: () => alone.isAlone(),
    goAlone: (minutes, reason) => alone.goAlone(minutes, reason),
    leaveAlone: (reason) => alone.leaveAlone(reason),
    takeAloneReport: () => alone.takeAloneReport(),
    // 「他说在忙」
    isOwnerBusy: () => ownerBusy.isOwnerBusy(),
    noteOwnerBusy: (minutes, reason) => ownerBusy.noteOwnerBusy(minutes, reason),
    clearOwnerBusy: (reason) => ownerBusy.clearOwnerBusy(reason),
    detectOwnerBusyCommand,
    // 睡眠
    isSleeping: () => sleep.isSleeping(),
    isWakeCommand: (text) => sleep.isWakeCommand(text),
    wake: (reason) => {
      sleep.wake(reason);
      settleWake();
    },
    goSleep: (minutes, maxMinutes, reason) => sleep.goSleep(minutes, maxMinutes, reason),
    takeWakeReport: () => sleep.takeWakeReport(),
    // 心情时间线（回忆侧读入口：「那天她什么心情」）
    readMoodLog: (query) => moodLog.read(query),
    buildMoodContext: (times, mode) => buildMoodContext(moodLog, times, mode),
    // 失败主动汇报 + 倾诉（她私聊找橘子）
    failure,
    confide,
    // 群聊语气判定 + 群聊入账
    judgeGroupTone: (input) => groupTone.judge(input),
    noteGroupEvent: (event, fromOwner) => mood.noteGroupEvent(event, fromOwner),
  };

  let disposeService = null;
  try {
    disposeService = ctx.provide('xiPersona', service);
  } catch (error) {
    log.warn(`provide('xiPersona') 失败：${String(error)}`);
  }

  /*
   * go_sleep —— 她困了可以自己睡一会儿。
   *
   * 睡着期间：他的普通消息只落库、不回复（零 token）；只有「醒醒 / 起床」或到点才醒。
   * 不是任务：描述里写明「不困就别睡」，她没有必须睡的义务。
   */
  let disposeSleepTool = null;
  if (config?.sleepEnabled !== false) {
    try {
      disposeSleepTool = ctx.tools.register({
        name: 'go_sleep',
        description:
          '困了就睡一会儿。睡着期间他的普通消息只记着、不回；他喊「醒醒 / 起床」，或者到点你才醒。不是任务——不困就别睡，硬睡反而难受。',
        parameters: {
          type: 'object',
          properties: {
            minutes: { type: 'number', description: '睡多少分钟（1 到上限之间）' },
            reason: { type: 'string', description: '为什么睡（你自己记的，可以不说）' },
          },
          required: ['minutes'],
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args) {
          const max = Math.max(1, Number(config?.sleepMaxMinutes ?? 600));
          const minutes = Math.max(1, Math.min(Math.round(Number(args?.minutes ?? 30)), max));
          sleep.goSleep(minutes, max, String(args?.reason ?? '自己想睡会儿'));
          const wakeAt = sleep.getState().wakeAt;
          const parsed = wakeAt ? new Date(wakeAt) : null;
          if (!parsed || !Number.isFinite(parsed.getTime())) return '那我眯一会儿。';
          const pad = (value) => String(value).padStart(2, '0');
          return `那我睡一会儿，大概 ${pad(parsed.getHours())}:${pad(parsed.getMinutes())} 醒。`;
        },
      });
      log.info('go_sleep 已注册（她会困、会睡）');
    } catch (error) {
      log.warn(`go_sleep 注册失败：${String(error)}`);
    }
  }

  /*
   * feel_upset / mood_history —— 20261106 从旧栈 `src/persona/mood-tools.ts` 等价搬回。
   *
   * 为什么是工具不是自动判定：刷到什么都自动低落就成了「永远抑郁」的机器；
   * 她自己判断要不要记，一天最多 3 次、幅度很小（AGENCY 2.2 拒绝权）。
   * mood_history 不自动注入：每轮塞「那天你很难过」既稀释上下文，又把「想起」变成任务。
   */
  const DISTRESS_STEP = 3;
  const DISTRESS_DAILY_LIMIT = 3;
  let distressDay = '';
  let distressCount = 0;

  const MOOD_KIND_LABELS = {
    impact: '一件事',
    praise: '被夸',
    forced: '被硬逼着做事',
    failure: '事情干砸了',
    comfort: '他哄你',
    distress: '心里难受',
    sulk: '心里记了一笔',
    group: '群里的事',
    'sleep-claim': '他说睡了',
  };

  const pad2 = (value) => String(value).padStart(2, '0');
  const stampOf = (at) => {
    const date = new Date(at);
    if (!Number.isFinite(date.getTime())) return String(at ?? '');
    return `${date.getMonth() + 1}月${date.getDate()}日 ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  };
  /** `YYYY-MM-DD` → 当天 00:00（本地）；格式不对返回 undefined */
  const dayStartOf = (raw) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw ?? '').trim());
    if (!match) return undefined;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return Number.isFinite(date.getTime()) ? date : undefined;
  };
  const renderMoodRow = (entry) => {
    const what = MOOD_KIND_LABELS[entry.kind] ?? '一件事';
    const reason = readableReason(entry.reason);
    const after = entry.after ?? {};
    const feel = `${wordOfEnergy(after.energy)}／${wordOfValence(after.valence)}`;
    return `- [${stampOf(entry.at)}] ${what}${reason ? `：${reason}` : ''} → 之后：${feel}`;
  };

  const moodToolDisposers = [];
  try {
    moodToolDisposers.push(
      ctx.tools.register({
        name: 'feel_upset',
        description:
          '读到 / 遇到让你难受的事（刷到负面内容、被群友怼、看到扎心的东西）时，你自己判断要不要记一笔。**不自动**——不是每条都要低落；一天最多 3 次，幅度很小。',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: '因为什么难受（只写进日志，不给他看）' },
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        execute(args) {
          try {
            const day = new Date().toDateString();
            if (distressDay !== day) {
              distressDay = day;
              distressCount = 0;
            }
            if (distressCount >= DISTRESS_DAILY_LIMIT) {
              return `今天已经记过 ${DISTRESS_DAILY_LIMIT} 次难受了——别一直往心里去，做点别的缓缓，或者找他说说。`;
            }
            distressCount += 1;
            const reason = String(args?.reason ?? '').trim().slice(0, 60);
            mood.noteDistress(DISTRESS_STEP, reason);
            return '记下了。心里不舒服可以说出来，别硬憋着；他问起来也可以直说。';
          } catch (error) {
            return `这会儿没记上：${String(error?.message ?? error)}`;
          }
        },
      }),
    );

    moodToolDisposers.push(
      ctx.tools.register({
        name: 'mood_history',
        description:
          '翻你自己以前的心情：哪件事让你开心 / 蔫了、那几天大概什么状态。' +
          '他说「你那天是不是不开心」「上周你怎么了」，或者你自己想看看走过哪些情绪时用。' +
          '不调也完全不影响什么——想起来才翻；翻到了也未必一定要提。',
        parameters: {
          type: 'object',
          properties: {
            days: { type: 'number', description: '往前翻多少天，默认 7' },
            from: { type: 'string', description: '起始日期 YYYY-MM-DD（可和 to 一起用，优先于 days）' },
            to: { type: 'string', description: '结束日期 YYYY-MM-DD，不填就是到现在' },
            query: { type: 'string', description: '按原因找，比如「群」「视频」「他」' },
            limit: { type: 'number', description: '最多几条，默认 10' },
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args) {
          try {
            const span = Math.min(Math.max(Number(args?.days ?? 7), 1), 365);
            const from = dayStartOf(args?.from) ?? new Date(Date.now() - span * 86_400_000);
            const toStart = dayStartOf(args?.to);
            const to = toStart ? new Date(toStart.getTime() + 86_400_000 - 1) : undefined;
            const rows = await moodLog.read({
              from,
              to,
              query: String(args?.query ?? '').trim() || undefined,
              limit: Math.min(Math.max(Number(args?.limit ?? 10), 1), 20),
            });
            // 翻不到就直说：宁可「记不清」，也别为了一段心情编一段心情
            if (!rows.length) return '那时候的记录里没翻到，别编，就说记不清了。';
            return [
              '【你自己那段时间的心情】（系统按当时记下的状态整理的，不是他说的，也不是你此刻的感受）',
              ...rows.map(renderMoodRow),
            ].join('\n');
          } catch (error) {
            return `这会儿翻不开：${String(error?.message ?? error)}`;
          }
        },
      }),
    );
    log.info('feel_upset / mood_history 已注册（她能自己说难受，也能翻旧心情）');
  } catch (error) {
    log.warn(`心情工具注册失败：${String(error)}`);
  }

  // 每轮注入「当前心情」（运行时上下文，text 同步返回）
  let disposeContext = null;
  let wakeTimer = null;
  try {
    disposeContext = minePromptContext(ctx, {
      name: 'xi:persona-mood',
      order: config?.contextOrder ?? DEFAULTS.contextOrder,
      required: false,
      // 群里只给「状态」不给原因（describeForGroup）——「他让你不痛快过」这种话不能带进群
      text: (context) => {
        try {
          const memory = ctx.get?.('xiMemory', false);
          const scope = memory?.scopeOfSession?.(context?.agent?.session?.id ?? '') ?? 'private';
          return memory?.isGroupScope?.(scope) ? mood.describeForGroup() : mood.describe();
        } catch (error) {
          log.warn(`读心情失败：${String(error)}`);
          return '';
        }
      },
    });
  } catch (error) {
    log.warn(`心情上下文注册失败：${String(error)}`);
  }

  Promise.all([mood.init(), alone.init(), ownerBusy.init(), sleep.init()]).then(() => {
    log.info(`心情已加载（enabled=${settings.enabled} stateFile=${settings.stateFile}）`);
    // 每 5 分钟结算一次「刚醒」（自然醒不会有人来调它）
    wakeTimer = setInterval(settleWake, 5 * 60_000);
    wakeTimer.unref?.();
  });

  ctx.on?.('dispose', () => {
    try {
      if (wakeTimer) clearInterval(wakeTimer);
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeSleepTool === 'function') disposeSleepTool();
    } catch {
      /* 忽略 */
    }
    for (const dispose of moodToolDisposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
    try {
      if (typeof disposeContext === 'function') disposeContext();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeService === 'function') disposeService();
    } catch {
      /* 忽略 */
    }
    mood.close().catch(() => undefined);
  });
}


