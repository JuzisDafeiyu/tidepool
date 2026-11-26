// @ts-check
/**
 * xi-phone —— 手机操控（旧栈 `src/phone/` + `src/plugins/phone.ts` 的等价搬迁）。
 *
 * 一条通道：phone_screen / phone_act 一步一步来。
 * 每执行一个动作就把「做了什么 + 执行结果 + 操作后的屏幕」交回主 Agent，
 * 下一步做什么由它自己决定。没有「丢给后台子代理整包跑」那条路。
 *
 * 挂载位置：**bundle 级（根 scope）**，不是 preset。
 * 两个原因：① 根 scope 才能 `provide('xiPhone')` 给 xi-dialog 消费（提问的回答）；
 * ② 工具注册成全局后，dsh UI 里新开的会话也照样能操作手机（她只有一个人）。
 *
 * 迁移期取舍（都写进 `md/migrate/玩手机/玩手机.md` 的「未搬」与 `md/migrate/待办.md`）：
 *   - 每轮 `wrapModelCall` 注入 → 用 `tools/post-execute` 把同样的内容贴回工具结果；
 *   - 截图喂给模型 → 新栈 ContentBlock 的 image 要走 attachment，形状没验，v1 仍按旧默认 `vision=false` 只给文字；
 *   - `exec_logs` 落库 / `releaseSessionQueue` / pc、dsh 的忙标记 / ComfyUI 的 last_image → 依赖的域没搬，先降级并登记。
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
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';

import { createAskService } from './lib/ask.js';
import { createBrowseStore } from './lib/browse.js';
import { notePhoneRound, notePhoneSend } from './lib/experience.js';
import { createPlayJournal } from './lib/play-journal.js';
import { createPhoneController } from './lib/controller.js';
import { createPlaySession } from './lib/play-session.js';
import { createRepliedStore, targetFingerprint } from './lib/replied.js';
import { createRuntime } from './lib/runtime.js';
import { createSentLog, pageTitle, platformLabel } from './lib/sent.js';
import { createSocialTracker } from './lib/social.js';
import { createTaskCards } from './lib/task-card.js';
import { createTeaching } from './lib/teach.js';
import {
  PHONE_INTENT_PROMPT,
  classifyPhoneIntentByRule,
  describePhoneIntentContext,
  parseIntentAnswer,
} from './lib/intent.js';
import { resolveAppPackage } from './lib/app-aliases.js';
import { looksLikePayment } from './lib/payment.js';
import {
  buildSocialAccountHint,
  PHONE_ASK_PROMPT_HINT,
  PHONE_CLIP_PROMPT_HINT,
  PHONE_GROUP_HINT,
  PHONE_SHOW_PROMPT_HINT,
  PHONE_TOOL_PROMPT_HINT,
} from './lib/prompt.js';

export const name = 'xi-phone';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 配置 schema：UI 面板里改（键名与旧 `.env` 同名，默认值照旧栈 config.ts） */
export const Config = z.object({
  enabled: z.boolean().default(envFlag(process.env.PHONE_ENABLED)).description('手机操控总开关（旧 .env：PHONE_ENABLED）'),
  adbPath: z.string().default('').description('adb.exe 路径；留空自动探测 MuMu 自带 / PATH（ADB_PATH）'),
  serial: z.string().default('').description('目标设备序列号，如 127.0.0.1:16384；空 = 自动（PHONE_SERIAL）'),
  adbPort: z.number().default(16_384).description('MuMu 12 默认 adb 端口（MUMU_ADB_PORT）'),
  mumuManagerPath: z.string().default('').description('MuMuManager.exe 路径；留空自动探测（MUMU_MANAGER_PATH）'),
  mumuIndex: z.number().default(0).description('多开实例序号，0 = 主实例（MUMU_INDEX）'),
  bootTimeoutMs: z.number().default(180_000).description('等模拟器启动 / 开机超时（PHONE_BOOT_TIMEOUT_MS）'),
  commandTimeoutMs: z.number().default(20_000).description('单条 adb 命令超时（PHONE_CMD_TIMEOUT_MS）'),
  uiDumpTimeoutMs: z.number().default(1_200).description('单帧 uiautomator dump 超时（PHONE_UI_TIMEOUT_MS）'),
  uiSettleTimeoutMs: z.number().default(3_000).description('两帧快照的总预算（PHONE_UI_SETTLE_MS）'),
  uiSnapshotGapMs: z.number().default(250).description('两帧快照间隔（PHONE_UI_SNAPSHOT_GAP_MS）'),
  uiCacheMaxAgeMs: z.number().default(60_000).description('同一页面的 UI 树最多复用多久（PHONE_UI_CACHE_MAX_AGE_MS）'),
  dumpDiag: z.boolean().default(false).description('取树诊断：每次 dump 记一行到 data/phone（PHONE_DUMP_DIAG）'),
  stepWaitMaxMs: z.number().default(2_500).description('单步 wait 上限，避免一步白等十几秒（PHONE_STEP_WAIT_MS）'),
  animatedExclude: z
    .string()
    .default('')
    .description('显式排除区域：pkg:x1,y1,x2,y2;pkg:...（PHONE_ANIMATED_EXCLUDE）'),
  actionDelayMs: z.number().default(450).description('每次操作后等界面渲染（PHONE_ACTION_DELAY_MS）'),
  maxSteps: z.number().default(15).description('状态里显示的单次最多操作步数（PHONE_MAX_STEPS）'),
  vision: z.boolean().default(false).description('视觉输入（v1 尚未接新栈图片通道，先保持 false）'),
  screenshotWidth: z.number().default(900).description('压缩截图宽度（PHONE_SCREENSHOT_WIDTH）'),
  clipSeconds: z.number().default(8).description('分享视频时录屏秒数（PHONE_CLIP_SECONDS）'),
  askTimeoutMs: z.number().default(180_000).description('截图提问等回答的上限（PHONE_ASK_TIMEOUT_MS）'),
  maxElements: z.number().default(120).description('一次看屏幕最多列多少元素（PHONE_MAX_ELEMENTS）'),
  maxText: z.number().default(60).description('单个元素文案最多多少字（PHONE_MAX_TEXT）'),
  playIdleMinutes: z.number().default(10).description('没人叫她时，安静满多久才允许自己玩（PHONE_PLAY_IDLE_MINUTES）'),
  playMaxMinutes: z.number().default(0).description('一次自己玩最长多久；0 不限（PHONE_PLAY_MAX_MINUTES）'),
  browseSeenDir: z.string().default('data/phone').description('刷手机记录 / 台账目录（相对仓库根或 dataRoot）'),
  browseSeenKeepDays: z.number().default(3).description('「今天看过」去重清单保留几天（0 永久）'),
  playJournalKeepDays: z.number().default(0).description('玩耍流水保留几天（0 永久）'),
  sentLogKeepDays: z.number().default(0).description('发送台账保留几天（0 永久）'),
  teachingTtlMinutes: z.number().default(30).description('教学模式多久没动作自动退出'),
  ownerBilibiliName: z.string().default('希望有羽毛和翅膀').description('橘子的 b 站昵称（@ 他用）'),
  ownerXiaoheiheName: z.string().default('橘子3被大肥鱼夺舍版').description('橘子的小黑盒昵称（@ 他用）'),
  privateSessionId: z
    .string()
    .default('xi-main')
    .description('私聊磁盘会话 id（要和 xi-dialog 的同名配置一致；手机域靠它认出「这是他」）'),
  intentModelEnabled: z
    .boolean()
    .default(true)
    .description('手机有动静时用模型判意图（在办 / 在玩 / 刚被喊停）；纯闲聊只走规则，省调用'),
});

export const inject = ['tools', 'systemPrompt', 'xiCore', 'agents', 'agentPresets', 'agentDefaultModel', 'llm'];

/** 旧 `.env` 的布尔写法（true / 1 / yes / on） */
function envFlag(value) {
  const text = String(value ?? '')
    .trim()
    .toLowerCase();
  return text === 'true' || text === '1' || text === 'yes' || text === 'on';
}

/** 默认值（与旧栈 `src/config.ts` 的 phone 段逐条对齐） */
const DEFAULTS = {
  // 旧键 PHONE_ENABLED：迁移期 .env 开了就该开（schema 默认 false 会把 env 冲掉，见下面 apply）
  enabled: envFlag(process.env.PHONE_ENABLED),
  adbPath: process.env.ADB_PATH || '',
  serial: process.env.PHONE_SERIAL || '',
  adbPort: Number(process.env.MUMU_ADB_PORT || 16_384),
  mumuManagerPath: process.env.MUMU_MANAGER_PATH || '',
  mumuIndex: Number(process.env.MUMU_INDEX || 0),
  bootTimeoutMs: Number(process.env.PHONE_BOOT_TIMEOUT_MS || 180_000),
  commandTimeoutMs: Number(process.env.PHONE_CMD_TIMEOUT_MS || 20_000),
  uiDumpTimeoutMs: Number(process.env.PHONE_UI_TIMEOUT_MS || 1_200),
  uiSettleTimeoutMs: Number(process.env.PHONE_UI_SETTLE_MS || 3_000),
  uiSnapshotGapMs: Number(process.env.PHONE_UI_SNAPSHOT_GAP_MS || 250),
  uiCacheMaxAgeMs: Number(process.env.PHONE_UI_CACHE_MAX_AGE_MS || 60_000),
  dumpDiag: process.env.PHONE_DUMP_DIAG === 'true' || process.env.PHONE_DUMP_DIAG === '1',
  stepWaitMaxMs: Number(process.env.PHONE_STEP_WAIT_MS || 2_500),
  animatedExclude: process.env.PHONE_ANIMATED_EXCLUDE || '',
  actionDelayMs: Number(process.env.PHONE_ACTION_DELAY_MS || 450),
  maxSteps: Number(process.env.PHONE_MAX_STEPS || 15),
  vision: process.env.PHONE_VISION === 'true' || process.env.PHONE_VISION === '1',
  screenshotWidth: Number(process.env.PHONE_SCREENSHOT_WIDTH || 900),
  clipSeconds: Number(process.env.PHONE_CLIP_SECONDS || 8),
  askTimeoutMs: Number(process.env.PHONE_ASK_TIMEOUT_MS || 180_000),
  maxElements: Number(process.env.PHONE_MAX_ELEMENTS || 120),
  maxText: Number(process.env.PHONE_MAX_TEXT || 60),
  playIdleMinutes: Number(process.env.PHONE_PLAY_IDLE_MINUTES || 10),
  playMaxMinutes: Number(process.env.PHONE_PLAY_MAX_MINUTES || 0),
  browseSeenDir: process.env.PHONE_BROWSE_SEEN_DIR || 'data/phone',
  browseSeenKeepDays: Number(process.env.PHONE_BROWSE_SEEN_KEEP_DAYS || 3),
  playJournalKeepDays: Number(process.env.PHONE_PLAY_JOURNAL_KEEP_DAYS || 0),
  sentLogKeepDays: Number(process.env.PHONE_SENT_LOG_KEEP_DAYS || 0),
  teachingTtlMinutes: 30,
  ownerBilibiliName: process.env.SOCIAL_OWNER_BILIBILI_NAME || '希望有羽毛和翅膀',
  ownerXiaoheiheName: process.env.SOCIAL_OWNER_XIAOHEIHE_NAME || '橘子3被大肥鱼夺舍版',
};


/** 解析 `PHONE_ANIMATED_EXCLUDE`：`pkg:x1,y1,x2,y2;...` */
function parseAnimatedExclude(value) {
  const text = String(value ?? '').trim();
  if (!text) return [];
  /** @type {Array<{packageName:string,x1:number,y1:number,x2:number,y2:number}>} */
  const out = [];
  for (const part of text.split(';')) {
    const [pkg, rect] = part.split(':');
    if (!pkg || !rect) continue;
    const nums = rect.split(',').map((item) => Number(item.trim()));
    if (nums.length !== 4 || nums.some((item) => !Number.isFinite(item))) continue;
    out.push({ packageName: pkg.trim(), x1: nums[0], y1: nums[1], x2: nums[2], y2: nums[3] });
  }
  return out;
}

/** 会话 id → 私聊 QQ（不是 QQ 私聊返回 null） */
function qqOf(sessionId) {
  const matched = /^private:(\d+)/.exec(String(sessionId ?? ''));
  return matched ? Number(matched[1]) : null;
}

/** 是不是群会话
 *  两种叫法都要认：`group:<gid>`（旧栈 / 测试用）和 `xi-group-<gid>`（xi-dialog 真跑用）。
 *  20261105 19:24 真机炸出来的：只认前一种 → 群里那道门等于没装，她真在群里翻了手机屏幕、
 *  还把他 b 站消息页的内容念了出来。 */
export function isGroupSession(sessionId) {
  const text = String(sessionId ?? '');
  return text.startsWith('group:') || text.startsWith('xi-group-');
}

/** 会话 id → 手机域的状态键：`private:<qq>:<ts>` 归一成 `private:<qq>`
 *  （旧栈一个私聊从头到尾同一个 sessionId；新栈每句新建会话，手机域的状态必须按人算）
 *  另外把 xi-dialog 的 `xi-group-<gid>` 也归一到 `group:<gid>`，不然同一个群每句一个新键。
 * @param {string} sessionId
 * @returns {string}
 */
export function stateKeyOf(sessionId) {
  const text = String(sessionId ?? '');
  const xiGroup = /^xi-group-(\d+)$/.exec(text);
  if (xiGroup) return `group:${xiGroup[1]}`;
  const matched = /^(private:\d+|group:\d+)(?::.*)?$/.exec(text);
  return matched ? matched[1] : text;
}

/** 把单步结果渲染成模型能读的文本 */
function formatStepResult(result) {
  const tail = result.screen.screenshotDataUri
    ? '（操作后的截图紧跟在下面，看着截图判断下一步。）'
    : '（这次没有附图，按上面的元素列表判断下一步。）';

  if (result.action === '查看屏幕') {
    return ['【当前屏幕】', result.screen.text, '', tail].join('\n');
  }

  const head = result.ok
    ? `【已执行】${result.action} → ${result.detail}`
    : `【执行失败】${result.action} → ${result.detail}`;

  return [head, '', '【操作后的屏幕】', result.screen.text, '', tail].join('\n');
}

/** 把浏览提醒接到工具结果后面 */
function withBrowseHints(text, hints) {
  return hints.length > 0 ? `${text}\n\n${hints.join('\n')}` : text;
}

/**
 * 手机工具失败时返回给模型的话
 * adb 原文她读不懂；掉线单独说清楚，让她按自己的语气跟橘子说一声。
 */
function phoneFailureText(prefix, message) {
  if (!/device\s+['"]?[^\s'"]+['"]?\s+not found|device offline|no devices\/?emulators? found|error:\s*closed/i.test(message)) {
    return `${prefix}：${message}`;
  }
  return (
    `${prefix}：手机连不上（${message}）。模拟器可能被关掉了，重连也没成功——` +
    '别假装看到了屏幕上的内容，也别接着点；跟他说一声，让他看看模拟器。'
  );
}

/** 把工具入参整理成控制器认识的动作 */
function toStepAction(input) {
  switch (input.action) {
    case 'tap':
    case 'long_press':
      return { action: input.action, index: input.index, x: input.x, y: input.y };
    case 'swipe':
      return {
        action: 'swipe',
        direction: input.direction,
        x: input.x,
        y: input.y,
        x2: input.x2,
        y2: input.y2,
      };
    case 'input': {
      const text = input.text?.trim();
      if (!text) throw new Error('input 动作需要给出 text');
      return { action: 'input', text, index: input.index };
    }
    case 'key': {
      const key = input.key?.trim();
      if (!key) throw new Error('key 动作需要给出按键名');
      return { action: 'key', key };
    }
    case 'open_app': {
      const app = input.app?.trim();
      if (!app) throw new Error('open_app 动作需要给出应用包名');
      return { action: 'open_app', app: resolveAppPackage(app) };
    }
    case 'wait':
      return { action: 'wait', ms: input.ms };
    case 'clipboard':
      return { action: 'clipboard' };
    case 'back':
      throw new Error('back 动作由工具层单独处理');
    default:
      throw new Error(`不支持的动作：${String(input.action)}`);
  }
}

/**
 * 把做过的一步记进动作栈
 * 模型标了 risk 就不可逆；没标就按可逆处理，反向动作取最保守的那个。
 */
function buildStepRecord(input, step) {
  const base = { kind: input.action, label: step.action, app: step.screen.packageName, at: Date.now() };

  if (input.risk) return { ...base, reversible: false };

  switch (input.action) {
    case 'input':
      return { ...base, reversible: true, undo: { type: 'clear_input' } };
    case 'swipe': {
      const reverse =
        input.direction === 'up'
          ? 'down'
          : input.direction === 'down'
            ? 'up'
            : input.direction === 'left'
              ? 'right'
              : input.direction === 'right'
                ? 'left'
                : undefined;
      return {
        ...base,
        reversible: true,
        undo: {
          type: 'swipe',
          direction: reverse,
          x1: input.x,
          y1: input.y,
          x2: input.x2,
          y2: input.y2,
        },
      };
    }
    case 'open_app':
      return { ...base, reversible: true, undo: { type: 'key', key: 'home' } };
    case 'wait':
    case 'clipboard':
      return { ...base, reversible: false };
    default:
      return { ...base, reversible: true, undo: { type: 'key', key: 'back' } };
  }
}

export function apply(ctx, config) {
  /*
   * 先取注入属性再回退 ctx.get：apply 阶段 `ctx.get('xiCore')` 可能还拿不到（服务没提交完），
   * 拿不到就会让下面 `core?.dryRun !== false` 恒真 —— 表现是「dryRun 已经关了，截图还是只存不发」。
   * xi-onebot / xi-memory 都是 `ctx.xiCore ?? ctx.get(...)`，这里对齐。
   */
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-phone] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-phone] ${t}`),
    debug: (t) => ctx.logger?.debug?.(`[xi-phone] ${t}`),
    error: (t) => ctx.logger?.error?.(`[xi-phone] ${t}`),
  };

  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  log.debug(`core=${core ? 'ok' : '缺失'} core.dryRun=${String(core?.dryRun)}`);
  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const repoRoot = core?.paths?.repoRoot ?? path.resolve(HERE, '../..');
  // 兼容旧写法 `data/phone`：相对路径一律落到 `<dataRoot>/…` 下
  const recordDir = path.isAbsolute(cfg.browseSeenDir)
    ? cfg.browseSeenDir
    : cfg.browseSeenDir.startsWith('data/')
      ? path.join(dataRoot, cfg.browseSeenDir.slice('data/'.length))
      : path.join(dataRoot, cfg.browseSeenDir);

  /*
   * UI 开关或旧 `.env`（PHONE_ENABLED）任一打开即开（AGENTS 1.3 迁移期口径）。
   * 只写 `cfg.enabled === true` 的话，schema 的 `default(false)` 会把 DEFAULTS 里读到的
   * PHONE_ENABLED 冲成 false——表现就是「.env 里开了，日志说未启用」（xi-onebot 同款坑）。
   */
  const enabled = cfg.enabled === true || envFlag(process.env.PHONE_ENABLED);

  /*
   * 私聊固定会话 id（C4）：xi-dialog 把私聊会话固定成 `xi-main` 之后，
   * 手机域原先「从 `private:<qq>` 里抠 QQ 号」的假设就不成立了——
   *   - `qqOf('xi-main')` → null → `phone_show` 误判成「不是 QQ 私聊」，截图只落盘不发；
   *   - `stateKeyOf('xi-main')` → 'xi-main'，而 `handleIncoming` 拿的是 `private:<qq>`，
   *     两套 key 对不上 → 忙碌标记 / 插话 pause / 喊停 全失效（B1 也拦不住）。
   * 所以这里统一按「固定会话 id 归一到 owner 的私聊」处理，其余照旧。
   */
  const fixedPrivateSession = String(cfg.privateSessionId ?? '').trim() || 'xi-main';
  const ownerQqOf = () => Number(core?.ownerQq || 0) || 0;
  const isFixedPrivate = (sessionId) => {
    const text = String(sessionId ?? '');
    return text === fixedPrivateSession || text.startsWith(`${fixedPrivateSession}:`);
  };

  /** @param {string} sessionId */
  const phoneKeyOf = (sessionId) => {
    const qq = ownerQqOf();
    if (qq && isFixedPrivate(sessionId)) return `private:${qq}`;
    return stateKeyOf(sessionId);
  };

  /** @param {string} sessionId */
  const phoneQqOf = (sessionId) => {
    const direct = qqOf(sessionId);
    if (direct) return direct;
    const qq = ownerQqOf();
    return qq && isFixedPrivate(sessionId) ? qq : null;
  };
  const phoneCfg = {
    ...cfg,
    // 把上面算好的总开关带进去，否则 controller 读到的仍是 schema 的 false（env 开了也白开）
    enabled,
    animatedExclude: parseAnimatedExclude(cfg.animatedExclude),
    playIdleMs: Math.max(0, Number(cfg.playIdleMinutes) || 0) * 60_000,
    playMaxMs: Math.max(0, Number(cfg.playMaxMinutes) || 0) * 60_000,
    askTimeoutMs: Math.max(10_000, Number(cfg.askTimeoutMs) || 180_000),
    adbPort: Number(cfg.adbPort) || 16_384,
    mumuIndex: Number(cfg.mumuIndex) || 0,
    bootTimeoutMs: Number(cfg.bootTimeoutMs) || 180_000,
    commandTimeoutMs: Number(cfg.commandTimeoutMs) || 20_000,
    actionDelayMs: Number(cfg.actionDelayMs) || 450,
    maxElements: Number(cfg.maxElements) || 120,
    maxText: Number(cfg.maxText) || 60,
    stepWaitMaxMs: Number(cfg.stepWaitMaxMs) || 2_500,
    screenshotWidth: Number(cfg.screenshotWidth) || 900,
    maxSteps: Number(cfg.maxSteps) || 15,
    clipSeconds: Math.min(Math.max(Number(cfg.clipSeconds) || 8, 2), 30),
  };

  const browse = createBrowseStore({
    dir: recordDir,
    keepDays: Number(cfg.browseSeenKeepDays) || 0,
  });
  const playSession = createPlaySession({ browse });
  const runtime = createRuntime(dataRoot);
  const teaching = createTeaching({ ttlMs: Math.max(60_000, (Number(cfg.teachingTtlMinutes) || 30) * 60_000) });
  const taskCards = createTaskCards(recordDir);
  const social = createSocialTracker(dataRoot);
  const sent = createSentLog({ dir: recordDir, keepDays: Number(cfg.sentLogKeepDays) || 0 });
  const replied = createRepliedStore(dataRoot);
  const playJournal = createPlayJournal({ dir: recordDir, keepDays: Number(cfg.playJournalKeepDays) || 0 });

  /*
   * 经历层：她刷完一轮手机 / 真发出去一条，各留一行「我做过什么」。
   * 懒取：xi-memory 可能比这里晚装配；没接上 / 写失败都不影响这一次玩手机。
   */
  const noteExperience = (entry) => ctx.get?.('xiMemory', false)?.noteExperience?.(entry);

  /** 失败上报（xi-observe 没装就静默） */
  const reportFailure = (event, message, error) => {
    try {
      ctx.get?.('xiObserve', false)?.reportError?.({
        level: 'error',
        component: 'phone',
        event,
        message,
        error,
      });
    } catch {
      /* 上报失败不影响主流程 */
    }
  };

  /** 手机操控器（总开关关着 / 找不到 adb 时为 null） */
  const controller = createPhoneController({
    config: phoneCfg,
    logger: log,
    repoRoot,
    dataDir: path.join(dataRoot, 'phone'),
    social,
    reportError: (info) => reportFailure(info.event, info.message),
    /*
     * 动作流水（B5）：每步结束报一条给 xi-observe 的事件通道（`data/events/`）。
     * 旧栈进 Mongo `exec_logs`；新栈不另起一套文件，统一走观察域，排查时一个地方看全。
     */
    onStep: (info) => {
      try {
        ctx.get?.('xiObserve', false)?.reportEvent?.({
          component: 'phone',
          event: 'phone_action',
          detail: info,
        });
      } catch {
        /* 观察域没装就算了，不影响操作 */
      }
    },
  });

  /* ── 提问：把截图发给橘子，等他回 ───────────────────────────── */
  const onebot = () => {
    try {
      return ctx.get?.('xiOnebot', false) ?? null;
    } catch {
      return null;
    }
  };

  /** 发一条私聊（文本 / base64 图片 / base64 视频），dry-run 由 xi-onebot 拦 */
  const sendPrivate = async (qq, segments) => {
    const bot = onebot();
    if (!bot?.sendPrivateMsg) throw new Error('OneBot 没接上');
    return bot.sendPrivateMsg(qq, segments);
  };

  const ask = createAskService({
    timeoutMs: phoneCfg.askTimeoutMs,
    logger: log,
    send: async (question, screenshot) => {
      const owner = Number(core?.ownerQq ?? 0) || 0;
      if (!owner) return false;
      try {
        /** @type {any[]} */
        const segments = [{ type: 'text', data: { text: `【她问你】${question}` } }];
        if (screenshot && screenshot.length > 0) {
          segments.push({
            type: 'image',
            data: { file: `base64://${screenshot.toString('base64')}` },
          });
        }
        await sendPrivate(owner, segments);
        return true;
      } catch (error) {
        log.warn(`提问发送失败：${String(error)}`);
        return false;
      }
    },
  });

  /** 提示词：手机工具说明 + 社交账号 + 可选三件（群里再加一段分寸，其余一模一样） */
  const phonePromptText = (options = {}) => {
    if (!enabled || !controller) return '';
    const parts = [PHONE_TOOL_PROMPT_HINT];
    if (core?.ownerQq) parts.push(PHONE_ASK_PROMPT_HINT);
    parts.push(PHONE_SHOW_PROMPT_HINT);
    parts.push(PHONE_CLIP_PROMPT_HINT);
    parts.push(
      buildSocialAccountHint({
        ownerBilibiliName: String(cfg.ownerBilibiliName ?? ''),
        ownerXiaoheiheName: String(cfg.ownerXiaoheiheName ?? ''),
      }),
    );
    if (options.inGroup) parts.push(PHONE_GROUP_HINT);
    return parts.join('\n');
  };

  let disposePrompt = null;
  if (enabled && controller) {
    try {
      disposePrompt = minePromptContext(ctx, {
        name: 'xi:phone',
        order: 700,
        required: false,
        /*
         * 群里也给（20261117 橘子定）：这台模拟器是她自己的手机，不是「他借给她的设备」。
         * 所以群里不设「一律不动手机」那道门——真正要守的是她说了什么（他账号里的消息 / 通知 /
         * 联系人别往外念），那一条写在提示词里，由她自己拿捏。
         * 私聊 / UI 那一侧照旧只在「这一轮真跟手机有关」时出现，省上下文。
         */
        text: (context) => {
          const sessionId = context?.agent?.session?.id ?? '';
          const inGroup = isGroupSession(sessionId);
          // 群里的意图不判（群友的话不算他说的），所以没法按「手机轮」筛 —— 群里一律给。
          if (!inGroup && !isPhoneTurnActive(sessionId)) return '';
          return phonePromptText({ inGroup });
        },
      });
      log.info('手机提示词已注册（私聊 / UI 会话只在手机轮出现；群里每轮都在）');
    } catch (error) {
      log.warn(`手机提示词注册失败：${String(error)}`);
    }
  }

  /* ── 每个会话的「这一句是什么意图」 ─────────────────────────── */
  /** @type {Map<string, {intent:string, selfInitiated:boolean}>} */
  const intents = new Map();

  /**
   * 这一轮真的跟手机有关吗（决定要不要带完整手机提示词）
   * 用 function 声明，注册提示词时可以先引用、调用时已初始化。
   * @param {string} sessionId
   * @returns {boolean}
   */
  function isPhoneTurnActive(sessionId) {
    const key = phoneKeyOf(sessionId);
    const intent = intents.get(key)?.intent ?? 'chat';
    return (
      playSession.isPhoneBusy(key) ||
      playSession.isPlaying(key) ||
      intent === 'task' ||
      intent === 'play' ||
      intent === 'back'
    );
  }

  /**
   * 调一次小模型判意图（只收 text-delta，带超时；失败一律由调用方回退规则）。
   * @param {Array<{role:string, content:Array<{type:string,text:string}>}>} messages
   * @returns {Promise<string>}
   */
  const callIntentModel = async (messages) => {
    const llm = ctx.get?.('llm', false);
    if (!llm?.stream) throw new Error('没有 llm 服务');
    const selection = ctx.get?.('agentDefaultModel', false)?.currentSelection?.() ?? {};
    const provider = selection.provider || 'deepseek-account';
    const model = selection.model || 'deepseek-flash';
    const timeoutMs = 5_000;

    const collect = async () => {
      let out = '';
      for await (const chunk of llm.stream({ provider, model, messages })) {
        if (chunk?.type === 'text-delta' && chunk?.text) out += chunk.text;
      }
      return out;
    };

    return await Promise.race([
      collect(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`意图模型超时（${timeoutMs}ms）`)), timeoutMs).unref?.(),
      ),
    ]);
  };

  /**
   * 这一句对手机是什么意思（模型 + 规则兜底）。
   *
   * **用户 20261102 定（B 方案）**：只在「手机有动静」时问模型——正在办 / 正在玩 / 刚被喊停，
   * 纯闲聊直接走规则。旧栈是每条私聊都判，这里省掉闲聊那部分调用（约 1/10）。
   * 模型答不出、超时、抛错，一律回退规则，绝不挡对话。
   *
   * @param {string} text
   * @param {string} key 手机域状态键
   * @param {'idle'|'playing'|'busy'} phoneState
   * @returns {Promise<'task'|'play'|'stop'|'resume'|'back'|'chat'>}
   */
  const classifyIntentAsync = async (text, key, phoneState) => {
    const ruleIntent = classifyPhoneIntentByRule(text, { phone: phoneState });
    if (cfg.intentModelEnabled !== true) return ruleIntent;

    const moving = phoneState !== 'idle' || playSession.isPhoneStopped(key);
    if (!moving) return ruleIntent;

    try {
      const facts = describePhoneIntentContext({ phone: phoneState });
      const raw = await callIntentModel([
        { role: 'system', content: [{ type: 'text', text: `${PHONE_INTENT_PROMPT}\n\n${facts}` }] },
        { role: 'user', content: [{ type: 'text', text: String(text ?? '').slice(0, 500) }] },
      ]);
      const parsed = parseIntentAnswer(raw);
      if (parsed) {
        log.debug(`手机意图：模型判 ${parsed}（规则 ${ruleIntent}）`);
        return parsed;
      }
      log.debug(`意图模型返回看不懂，改用规则：${String(raw).trim().slice(0, 40) || '（空）'}`);
    } catch (error) {
      log.debug(`意图模型调用失败，改用规则：${String(error)}`);
    }
    return ruleIntent;
  };

  /**
   * xi-dialog 收到私聊消息时调用：情绪/教学/喊停/意图都先过这里
   *
   * 顺序照旧栈 `chat.ts`：喊停优先于「回答手机提问」——
   * 「不玩手机了」不能被当成那个弹窗问题的回答，否则她一边答应停下、一边照着这句话继续点。
   * @param {string} text
   * @param {string} sessionId
   * @returns {Promise<{intent:'task'|'play'|'stop'|'resume'|'back'|'chat', consumed:boolean}>}
   */
  const handleIncoming = async (text, sessionId) => {
    const key = phoneKeyOf(sessionId);
    if (!key || isGroupSession(key)) return { intent: /** @type {const} */ ('chat'), consumed: false };
    playSession.noteUserMessage(key);

    const phoneState = playSession.isPhoneBusy(key)
      ? 'busy'
      : playSession.isPlaying(key)
        ? 'playing'
        : 'idle';
    const intent = await classifyIntentAsync(text, key, phoneState);

    if (intent === 'stop') {
      intents.set(key, { intent, selfInitiated: false });
      playSession.noteStop(key, text.trim().slice(0, 30));
      playSession.markPhoneStopped(key);
      ask.cancel(askKeyOf(key), '他让停手');
      runtime.noteActivity(key, runtime.describeCurrentActivity(key) || '放下手机了');
      teaching.apply(key, text);
      return { intent, consumed: false };
    }

    // 手机正在等她问的问题的回答：这条直接交给工具，不再另起一轮对话
    if (ask.answer(askKeyOf(key), text)) {
      return { intent, consumed: true };
    }

    intents.set(key, { intent, selfInitiated: false });

    /*
     * 他插话：手机那一步先停（新旧栈同一套：旧栈 langchain.ts:1552-1560）。
     *
     * 新栈同会话串行——他这句话还排在正跑着的那轮后面，所以挂起只能在这里做；
     * 不做的话手机那轮会一路点到底，他要等好几分钟才收到一句回复（B1，用户 20261102 定方案 2）。
     * 挂起后手机工具下一次调用会回「先回话」，那一轮就此收尾。
     *
     * 「他派活」不算插话：那种是接着干活，不是「先回话」（旧栈 interjectionWantsWork 同款）。
     * 喊停更不算（上面已提前 return，语义是「立刻停」而不是「先回话」）。
     */
    if (intent !== 'task' && playSession.isPhoneBusy(key) && !playSession.isPauseRequested(key)) {
      playSession.requestPause(key, 'interject');
      runtime.pushHint(
        key,
        `他插了一句：「${text.trim().slice(0, 80)}」——先按他说的改，别接着原来的往下走。`,
      );
      log.info('他插话：手机先停一步，这句已进手机信箱');
    }

    if (intent === 'resume' || intent === 'play') {
      playSession.noteResume(key);
      playSession.clearPhoneStopped(key);
    } else if (intent === 'task') {
      playSession.enterWorking(key, key);
      void taskCards.startTask(key, text);
    } else if (intent === 'back') {
      if (playSession.isPhoneBusy(key) || playSession.isPlaying(key)) {
        runtime.requestBack(key, 1);
        runtime.pushHint(key, `他让你退回上一步：「${text.trim().slice(0, 60)}」`);
      }
    }

    // 教学模式开关
    const signal = teaching.apply(key, text);
    if (signal !== 'none') {
      log.info(`教学模式：${signal === 'start' ? '进入（每步先问）' : '退出'}`);
      /*
       * 20261105 20:52（真机撞到的）：刚喊过「放下手机」，他紧接着说「我教你，跟着我点…」，
       * 那句被排成 task（派活），而「停手」只在 resume/play 时才松——于是教学模式进去了、
       * 手却一直被「他已经让你停了」拦着，一步都动不了。他开口要教，本来就是让他松手。
       */
      if (signal === 'start') playSession.clearPhoneStopped(key);
      if (signal === 'stop') {
        /*
         * 20261105 21:04（真机撞到的）：他说「结束教学模式」，可教学模式里派的那张任务卡还挂着，
         * 她继续在 b 站里点（21:05:38 还在点「分享」），紧接着来的消息就撞在「这一轮还在动手机」上，
         * 表现出来就是「这一轮没产出回复」。结束教学模式＝别再替我动了。
         */
        playSession.markPhoneStopped(key);
        ask.cancel(askKeyOf(key), '教学结束');
        void taskCards.finishTask(key);
      }
    }

    return { intent, consumed: false };
  };

  /** 提问按人挂起（QQ 私聊），不是按会话 */
  const askKeyOf = (sessionId) => {
    const qq = phoneQqOf(sessionId);
    return qq ? `qq:${qq}` : '';
  };

  /** 工具里拿到的「这一轮」（sessionId 已归一成手机域状态键） */
  const turnOf = (exec) => {
    const raw = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '');
    const sessionId = phoneKeyOf(raw);
    const intent = intents.get(sessionId)?.intent ?? 'chat';
    const selfInitiated = intents.get(sessionId)?.selfInitiated === true;
    return {
      sessionId,
      isGroup: isGroupSession(sessionId),
      qq: phoneQqOf(sessionId),
      intent,
      selfInitiated,
      turnId: String(exec?.rootCallId ?? exec?.callId ?? sessionId),
    };
  };

  /** 喊停次数（同一轮第二次被拦就直接收口） */
  /** @type {Map<string, number>} */
  const stopHits = new Map();

  /**
   * 手机工具的统一入口：**私聊、群里都能用**（20261117 橘子定：这台手机是她自己的）。
   * 用过手机就给会话打「手机忙碌」标记。
   * @param {{sessionId:string, isGroup:boolean, intent:string, selfInitiated:boolean, turnId:string}} turn
   * @param {() => Promise<string>} run
   * @returns {Promise<string>}
   */
  const runPhoneTool = async (turn, run) => {
    if (!controller) return '手机操控没开（在插件配置里打开「手机操控总开关」再用）。';

    // 他刚喊停：硬开关，第一个检查
    if (playSession.isPhoneStopped(turn.sessionId)) {
      const hits = (stopHits.get(turn.sessionId) ?? 0) + 1;
      stopHits.set(turn.sessionId, hits);
      return hits > 1
        ? '【停手】他已经让你停了。不再调用任何手机工具，这一轮到此为止。'
        : '【已停下】他刚让你停手，这一步不执行。回一句「好，放下了」就结束，不要再动手机。';
    }

    // 被挂起（他插话）：立刻暂停手机，先把手上的事放下
    if (playSession.isPauseRequested(turn.sessionId)) {
      if (playSession.pauseReason(turn.sessionId) === 'program') {
        return '【先停下】是程序要处理一条后台结果，不是他在跟你说话。手机先停，这一轮别调用任何手机工具。';
      }
      return (
        '【先回话】他正在跟你说话，手机先停下。' +
        '这一轮只用文字回他，不要调用任何手机工具，也不用说手机上的进度。'
      );
    }

    // 记一笔「手上有活」或「在玩」
    if (turn.intent === 'play' || turn.selfInitiated) {
      const allowed = playSession.enterPlaying(turn.sessionId, {
        explicit: !turn.selfInitiated,
        idleMs: turn.selfInitiated ? phoneCfg.playIdleMs : 0,
        turnId: turn.turnId,
      });
      if (!allowed) {
        return (
          '【先别玩】他刚让你停过，或者手机上还有事没结束，现在不能自己刷。' +
          '直接回他一句，不要动手机。'
        );
      }
    } else if (!playSession.isPlaying(turn.sessionId) && !turn.selfInitiated) {
      playSession.enterWorking(turn.sessionId, turn.turnId);
    }

    // 玩到时长上限
    const maxMs = phoneCfg.playMaxMs;
    if (playSession.isPlaying(turn.sessionId) && maxMs > 0 && playSession.playingForMs(turn.sessionId) >= maxMs) {
      return (
        '【该收手了】你这次已经玩了很久，到时间了。别再操作手机，' +
        '说一句「不玩了」或者把手上最后看到的东西说给他听，然后结束。'
      );
    }

    playSession.markPhoneBusy(turn.sessionId, turn.turnId);

    try {
      return await run();
    } finally {
      // 一「轮」之内可能多次工具调用；真正的释放交给 xi-dialog 的 turn 结束钩子。
      // 这里不释放：忙碌标记的语义就是「整轮都忙」（旧栈 releasePhoneTurn 同款）。
    }
  };

  const disposers = [];

  /** 注册一个工具（失败只记日志，不让整个插件挂掉） */
  const registerTool = (definition) => {
    try {
      disposers.push(ctx.tools.register(definition));
    } catch (error) {
      log.warn(`工具 ${definition.name} 注册失败：${String(error)}`);
    }
  };

  const textOutput = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  };

  if (enabled && controller) {
    /* ── phone_screen ─────────────────────────────────────────── */
    registerTool({
      name: 'phone_screen',
      description:
        '看一眼手机当前屏幕：返回前台应用、可交互元素（编号 + 坐标）和截图。只给你自己看，不会发到他那边——要让他看到这张图用 phone_show。页面在播视频/动画时会排除视频块后比较两次元素快照；拿不到树时用上一次的元素树降级（结果里会注明）。操作手机前先用它看清楚界面。',
      parameters: { type: 'object', properties: {} },
      output: textOutput,
      async execute(_args, exec) {
        const turn = turnOf(exec);
        return runPhoneTool(turn, async () => {
          try {
            const result = await controller.step({ action: 'observe' }, { sessionId: turn.sessionId });
            const hints = playSession.isPlaying(turn.sessionId)
              ? await browse.trackScreen(turn.sessionId, result.screen)
              : [];
            return withBrowseHints(formatStepResult(result), hints);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            reportFailure('screen_failed', message, error);
            return phoneFailureText('看屏幕失败', message);
          }
        });
      },
    });

    /* ── phone_act ────────────────────────────────────────────── */
    registerTool({
      name: 'phone_act',
      description:
        '在手机上执行一个动作（点击 / 长按 / 滑动 / 输入 / 按键 / 打开应用 / 等待 / back 退回上一步）。执行完会返回这一步的结果和操作后的屏幕，由你决定下一步。一次只做一个动作。发送 / 发布 / 删除 / 支付这类不可逆动作要标 risk=true。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['tap', 'long_press', 'swipe', 'input', 'key', 'open_app', 'wait', 'clipboard', 'back'],
            description:
              '要做的动作。back = 退回上一步（只有他明确说「返回去 / 回上一步 / 刚才点错了」时才用，不要自己退）',
          },
          index: { type: 'number', description: '要操作的元素编号（优先于坐标）' },
          x: { type: 'number', description: '点击 / 滑动起点 x（设备像素）' },
          y: { type: 'number', description: '点击 / 滑动起点 y（设备像素）' },
          x2: { type: 'number', description: '滑动终点 x' },
          y2: { type: 'number', description: '滑动终点 y' },
          direction: {
            type: 'string',
            enum: ['up', 'down', 'left', 'right'],
            description: '滑动方向；刷信息流想往下看新内容时填 up（手指向上滑）',
          },
          text: { type: 'string', description: 'input 要输入的文本' },
          app: {
            type: 'string',
            description: 'open_app 要启动的应用：填包名（例如 com.tencent.mm）或常见名字（bilibili / b站 / 小黑盒 / 微信）都可以',
          },
          key: { type: 'string', description: 'key 动作的按键：back / home / enter / recents / delete' },
          ms: { type: 'number', description: 'wait 动作等待的毫秒数' },
          risk: {
            type: 'boolean',
            description: '这一步不可逆时必须标 true：发送、发布、提交、删除、支付、转账、下单、确认购买。标了之后他就退不回来了',
          },
          again: {
            type: 'boolean',
            description: '明知道这条消息 24 小时内已经回过一次、还想再说一句时才填 true；平时不要填',
          },
          force: {
            type: 'boolean',
            description:
              '只有「【看过了】」拦下来、并且你确认是标题被截断认错了（其实没看过这条）时才填 true；想连着点同一屏的几条不算理由，别用它绕规矩',
          },
        },
        required: ['action'],
      },
      output: textOutput,
      async execute(input, exec) {
        const turn = turnOf(exec);

        /*
         * 教学模式：没先问过橘子，这一步就不执行（不碰 ADB），逼它先回头发问；
         * 问过、做了一步之后，又回到「先问」。
         */
        if (!turn.isGroup && teaching.isTeaching(turn.sessionId)) {
          if (!teaching.takeStepPermission(turn.sessionId)) {
            return (
              '【教学模式】他正在一步一步教你，这一步先别动手：' +
              '用 phone_ask 问一句「下一步该干什么」，等他回答再操作。'
            );
          }
        }

        const result = await runPhoneTool(turn, async () => {
          try {
            const playing = playSession.isPlaying(turn.sessionId);
            let shareNudge = '';

            // 退回上一步
            if (input.action === 'back') {
              sent.clearPending(turn.sessionId);
              const undone = await undoLastStep(turn.sessionId, controller, runtime);
              const hints =
                playing && undone.screen
                  ? await browse.noteStep(turn.sessionId, { kind: 'back' }, undone.screen)
                  : [];
              return withBrowseHints(undone.text, hints);
            }

            // 自己刷手机时：点之前先查「这条看过没有 / 这一屏点够了没有」
            let browseCheck = { blocked: false };
            if (playing && input.action === 'tap') {
              browseCheck = await browse.checkTap(
                turn.sessionId,
                { index: input.index, x: input.x, y: input.y },
                { force: input.force === true },
              );
              if (browseCheck.blocked) {
                return browseCheck.message ?? '这条已经看过了，别点；换一条或往下翻。';
              }
            }

            /*
             * 发送 / 发布类点击：先看这一屏是不是付款、同一条是不是回过。
             * 付款没有「过账窗口」时硬拦——手机里登的是他的账号，点下去钱真出去。
             */
            let replyTarget = null;
            if (input.action === 'tap' && input.risk === true) {
              const before = await controller.step({ action: 'observe' }, { sessionId: turn.sessionId });

              if (looksLikePayment(before.screen)) {
                return (
                  '【先别付】这一屏看起来是付款 / 提交订单。付款我这边还没接上「过账」那一步，' +
                  '先别点；要买什么、多少钱，先跟他说清楚，等他点头再说。' +
                  '手机里是他的账号，点下去钱就没了，撤不回。'
                );
              }

              replyTarget = targetFingerprint(before.screen, (pkg) => social.platformOf(pkg));
              if (replyTarget && (await replied.hasReplied(replyTarget)) && input.again !== true) {
                return (
                  '【这条回过了】24 小时内你已经回过这条消息一次。\n' +
                  '真想再说一句，就带 again=true 再发这一步；不想重复就返回列表换下一条。'
                );
              }
            }

            const step = await controller.step(toStepAction(input), { sessionId: turn.sessionId });
            if (replyTarget && step.ok) replied.noteReplied(replyTarget);

            runtime.recordStep(turn.sessionId, buildStepRecord(input, step));

            /*
             * 动作台账：
             *   1. input 成功后把原文暂存，下一步点「发送 / 发布」时记成「我发了什么」；
             *   2. risk 动作成功时单独记一笔原文（事后她自己都想不起发过什么）。
             */
            if (step.ok) {
              if (input.action === 'input') sent.rememberPending(turn.sessionId, input.text ?? '');

              if (input.risk) {
                const sentText = sent.takePending(turn.sessionId);
                void sent.record({
                  at: Date.now(),
                  platform: platformLabel(step.screen.packageName),
                  action: input.action,
                  text: sentText,
                  target: pageTitle(step.screen),
                });

                // 真发出去一条 = 她做过的事，记进经历层（发失败 / 没带原文都不算白干，照样留一行）
                notePhoneSend(noteExperience, {
                  platform: platformLabel(step.screen.packageName),
                  text: sentText,
                });

                if (sentText.trim()) {
                  shareNudge =
                    '（你刚发出去一条（评论/回复/动态）。要不要顺手把这条分享给他？' +
                    '可以用 phone_show 发张截图、phone_clip 录几秒，或者直接在回他的话里提一句你回了什么；' +
                    '不想分享就接着玩，发不发都由你定。）';
                }
              }

              void taskCards.noteStep(turn.sessionId, step.action);
            }

            const hints = playing
              ? await browse.noteStep(
                  turn.sessionId,
                  {
                    kind: input.action,
                    label: browseCheck.label,
                    screenKey: browseCheck.screenKey,
                    direction: input.direction,
                  },
                  step.screen,
                )
              : [];

            return withBrowseHints(formatStepResult(step), hints) + (shareNudge ? `\n\n${shareNudge}` : '');
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            reportFailure('act_failed', message, error);
            return phoneFailureText('这一步没做成', message);
          }
        });

        return teaching.isTeaching(turn.sessionId)
          ? `${result}\n\n【教学模式】这一步做完了。下一步之前先用 phone_ask 问他该干什么，别自己连着点。`
          : result;
      },
    });

    /* ── phone_browse_log ─────────────────────────────────────── */
    registerTool({
      name: 'phone_browse_log',
      description:
        '查今天在手机 b 站 / 小黑盒上真点开看过的帖子 / 视频（标题 + 多久之前）。' +
        '他问「刚刚看了哪些帖子」、或你自己记不清时用它；只扫标题没点进去的不算，查不到就照实说。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '最多几条，默认 8' },
          withinMinutes: { type: 'number', description: '只看最近多少分钟内的；不填就是今天全部' },
        },
      },
      output: textOutput,
      async execute({ limit, withinMinutes }, exec) {
        const turn = turnOf(exec);
        if (turn.isGroup) return '手机上刷了什么只在私聊里讲，群里我不说。';

        const withinMs = withinMinutes ? Math.round(Number(withinMinutes) * 60_000) : 0;
        const lines = await browse.seenLines({ limit: Number(limit) || 8, withinMs });

        if (lines.length === 0) {
          return (
            '今天没记到真点开看过的内容（只扫标题、没点进去的不算）。\n' +
            '别编标题：照实说「光扫了标题，没真看进去」就行；想看的话现在点开一条也会被记进来。'
          );
        }

        return ['今天真点开看过的：', ...lines, '', '（只记真点开过的，没列出来的就是没看。）'].join('\n');
      },
    });

    /* ── phone_sent_log ───────────────────────────────────────── */
    registerTool({
      name: 'phone_sent_log',
      description:
        '查今天你自己在手机里真发出去过什么：评论 / 回复 / 动态的**原文** + 在哪一页发的 + 什么时候。' +
        '他问「你刚回了什么」「为什么发那句话」、或你自己想不起发过啥时用它；查不到就照实说，别编。' +
        '只记发送 / 发布 / 提交这类动作，浏览和点赞不在里面。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '最多几条，默认 8' },
          withinMinutes: { type: 'number', description: '只看最近多少分钟内的；不填就是今天全部' },
        },
      },
      output: textOutput,
      async execute({ limit, withinMinutes }, exec) {
        const turn = turnOf(exec);
        if (turn.isGroup) return '手机上发过什么只在私聊里讲，群里我不说。';

        const withinMs = withinMinutes ? Math.round(Number(withinMinutes) * 60_000) : 0;
        const lines = await sent.lines({ limit: Number(limit) || 8, withinMs });

        if (lines.length === 0) {
          return (
            '这段时间没记到你真发出去过什么（点赞、只看不发的都不算）。\n' +
            '别编内容：照实说「没记到」或「记不清了」就行。'
          );
        }

        return [
          '你真发出去过的（都是你自己发的，原文在下面）：',
          ...lines,
          '',
          '（只记发送 / 发布 / 提交这类动作；发出去就撤不回。）',
        ].join('\n');
      },
    });

    /* ── phone_save_image ─────────────────────────────────────── */
    registerTool({
      name: 'phone_save_image',
      description:
        '把一张图存进手机相册（发帖 / 发动态时选图用）。source=screenshot 取当前屏幕截图。' +
        '只负责送进相册，配不配图、配哪张由你自己决定。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['last_image', 'screenshot'], description: 'screenshot = 当前手机屏幕' },
          name: { type: 'string', description: '相册里的文件名（不含扩展名），可省略' },
        },
      },
      output: textOutput,
      async execute({ source, name }, exec) {
        const turn = turnOf(exec);
        return runPhoneTool(turn, async () => {
          if (source === 'last_image') {
            return '现在没开画图（ComfyUI），拿不到刚画的图；要配图就先截个屏存进相册。';
          }

          try {
            const observed = await controller.step({ action: 'observe' }, { sessionId: turn.sessionId });
            const buffer = observed.screen.screenshot;
            if (!buffer || buffer.length === 0) return '没拿到图（截图是空的），这次没存成。';

            const base = (String(name ?? '').trim() || `xi-${Date.now()}`).replace(/[\\/:*?"<>|\s]/g, '');
            const remote = `/sdcard/Pictures/${base}.png`;
            const local = join(tmpdir(), `${base}.png`);

            try {
              await writeFile(local, buffer);
              await controller.device.pushFile(local, remote);
              await controller.device.scanMedia(remote);
              return `已经把当前屏幕截图存进手机相册：Pictures/${base}.png。发帖选图的时候挑它就行。`;
            } catch (error) {
              return phoneFailureText(
                '存进相册失败',
                error instanceof Error ? error.message : String(error),
              );
            } finally {
              await unlink(local).catch(() => undefined);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return phoneFailureText('截图失败', message);
          }
        });
      },
    });

    /* ── phone_ask ────────────────────────────────────────────── */
    if (core?.ownerQq) {
      registerTool({
        name: 'phone_ask',
        description:
          '把当前屏幕截图发给他并问一句，然后等他回答。看不懂界面、不确定该点哪儿、怕点错时用；回答会作为工具结果返回，你按回答继续操作。',
        parameters: {
          type: 'object',
          properties: {
            question: { type: 'string', description: '要问他的话，尽量具体，例如「这个弹窗要选哪个？」' },
          },
          required: ['question'],
        },
        output: textOutput,
        async execute({ question }, exec) {
          const turn = turnOf(exec);
          return runPhoneTool(turn, async () => {
            const key = askKeyOf(turn.sessionId);
            if (!key) return '现在没法向他提问（不是 QQ 私聊）。';

            try {
              const screen = await controller.step({ action: 'observe' }, { sessionId: turn.sessionId });
              const answer = await ask.ask(key, String(question ?? ''), screen.screen.screenshot);

              if (!answer) {
                if (playSession.isPhoneStopped(turn.sessionId)) {
                  return '【已停下】他刚让你停手（不玩了 / 关手机），别再操作手机，直接回他一句。';
                }
                return teaching.isTeaching(turn.sessionId)
                  ? '【没等到回答】他暂时没回。教学模式里先别自己点，把屏幕上看到的情况告诉他，等他回来再说。'
                  : '【没等到回答】他暂时没回。你可以先按最稳妥的方式继续，或者停在这里，把情况告诉他。';
              }

              const signal = teaching.apply(turn.sessionId, answer);
              if (signal === 'stop') {
                return (
                  `【他的回答】${answer}\n\n` +
                  '【教学模式已退出】他说不用再一步一步问了。接下来你可以自己连着操作，不用每次先问他。'
                );
              }
              if (signal === 'start') {
                return (
                  `【他的回答】${answer}\n\n` +
                  '【教学模式】从这个动作开始，每做一步之前都先用 phone_ask 问他。'
                );
              }

              if (teaching.isTeaching(turn.sessionId)) teaching.allowNextStep(turn.sessionId);
              return `【他的回答】${answer}\n\n按这个回答继续操作。`;
            } catch (error) {
              return `向他提问失败：${error instanceof Error ? error.message : String(error)}`;
            }
          });
        },
      });
    }

    /* ── phone_show ───────────────────────────────────────────── */
    registerTool({
      name: 'phone_show',
      description:
        '把手机当前屏幕截图直接发给他（原图，临时图，不会存进表情包库）。他说「截图给我看」「你看到什么了」时用。',
      parameters: {
        type: 'object',
        properties: {
          caption: { type: 'string', description: '配一句话说明这张截图在讲什么，可省略' },
        },
      },
      output: textOutput,
      async execute({ caption }, exec) {
        const turn = turnOf(exec);
        return runPhoneTool(turn, async () => {
          try {
            const screen = await controller.step({ action: 'observe' }, { sessionId: turn.sessionId });
            const buffer = screen.screen.screenshot;
            if (!buffer || buffer.length === 0) return '截图是空的，这次没发成。';

            // 不是 QQ 私聊（dsh UI 会话）：落盘，告诉他文件在哪
            if (!turn.qq) {
              const file = await saveShot(buffer);
              return `截图已经存到 ${file}，你可以直接打开看。`;
            }

            if (core?.dryRun !== false) {
              const file = await saveShot(buffer);
              return `（dry-run 期间截图不真发）截图已存到 ${file}；真发的那一晚这里会自动发到聊天里。`;
            }

            await sendPrivate(turn.qq, [
              { type: 'image', data: { file: `base64://${buffer.toString('base64')}` } },
            ]);
            return '【已发送成功】截图已经真的发到聊天里了，他那边能看到。接下来正常说图上有什么就行，千万别再说自己发不了图片。';
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            reportFailure('share_failed', message, error);
            return phoneFailureText('发送截图失败', message);
          }
        });
      },
    });

    /* ── phone_clip ───────────────────────────────────────────── */
    registerTool({
      name: 'phone_clip',
      description: `录一小段（${phoneCfg.clipSeconds} 秒）手机屏幕视频发给他。刷到好玩的视频 / 想让他看看动态画面时用，比截图更有现场感。`,
      parameters: {
        type: 'object',
        properties: {
          caption: { type: 'string', description: '配一句话，可省略' },
        },
      },
      output: textOutput,
      async execute({ caption }, exec) {
        const turn = turnOf(exec);
        return runPhoneTool(turn, async () => {
          try {
            const clip = await controller.recordClip(phoneCfg.clipSeconds);
            if (!clip) return '没录到（录屏失败了）。先用 phone_show 发张截图给他，或者只用文字说说。';

            if (!turn.qq) {
              const file = await saveClip(clip);
              return `录好了，已经存到 ${file}，你可以直接打开看。`;
            }
            if (core?.dryRun !== false) {
              const file = await saveClip(clip);
              return `（dry-run 期间视频不真发）录像已存到 ${file}；真发的那一晚会自动发到聊天里。`;
            }

            await sendPrivate(turn.qq, [
              { type: 'video', data: { file: `base64://${clip.toString('base64')}` } },
            ]);
            return `【已发送成功】${phoneCfg.clipSeconds} 秒的屏幕录像已经发到聊天里了。发完接着玩，不要停在这里等回复。`;
          } catch (error) {
            return `录屏失败：${error instanceof Error ? error.message : String(error)}`;
          }
        });
      },
    });

    log.info(
      `手机工具已就绪：phone_screen / phone_act / phone_browse_log / phone_sent_log / phone_save_image / phone_show / phone_clip${core?.ownerQq ? ' / phone_ask' : ''}`,
    );
  } else if (enabled && !controller) {
    log.warn('手机总开关开着，但操控器没建起来（看上面 adb 的错误）');
  } else {
    log.info('手机操控未启用（enabled=false）');
  }

  /* ── 工具结果的运行时注解（等价旧栈 withPhoneRuntime） ───────── */
  const PHONE_TOOL_NAMES = new Set([
    'phone_screen',
    'phone_act',
    'phone_show',
    'phone_clip',
    'phone_ask',
    'phone_save_image',
  ]);

  const onPostExecute = async (exec, result, next) => {
    const decision = await next();
    try {
      if (!PHONE_TOOL_NAMES.has(String(exec?.name ?? ''))) return decision;
      const sessionId = String(exec?.agent?.session?.id ?? '');
      if (!sessionId || isGroupSession(sessionId)) return decision;
      if (!playSession.isPhoneBusy(sessionId) && !playSession.isPlaying(sessionId)) {
        return decision;
      }

      /** @type {string[]} */
      const parts = [];

      const notes = runtime.drainNotes(sessionId);
      if (notes.length > 0) {
        parts.push(
          `【刚传来的结果】\n${notes.join('\n\n')}\n` +
            '（这不是他发的消息，是后台结果。看完该怎么办你自己定。）',
        );
      }

      const hints = runtime.drainHints(sessionId);
      if (hints.length > 0) {
        parts.push(`【他中途说】\n${hints.map((item) => `· ${item}`).join('\n')}`);
      }

      const backs = runtime.takeBackRequest(sessionId);
      if (backs > 0) {
        parts.push(
          `【他要退回去】把手机退回到上一步，一次退一步，退够 ${backs} 次。` +
            '不可逆的那一步（发送 / 发布 / 删除）退不回来，就停下告诉他，不要重复做一次。',
        );
      }

      if (playSession.isPhoneStopped(sessionId)) {
        parts.push('【立刻停手】他已经让你停了：不再调用任何手机工具，回一句就结束。');
      }

      const last = runtime.describeLastStep(sessionId);
      if (last) parts.push(`【你刚才在手机上】${last}`);

      if (parts.length === 0) return decision;

      // 只改内容、不改值：把注解接在原始文本后面
      if (decision.kind !== 'accept' || !decision.content) return decision;
      return {
        ...decision,
        content: [
          ...decision.content,
          { type: 'text', text: `\n\n${parts.join('\n\n')}` },
        ],
      };
    } catch (error) {
      log.warn(`工具结果注解失败（不影响结果本身）：${String(error)}`);
      return decision;
    }
  };

  try {
    ctx.on?.('tools/post-execute', onPostExecute);
  } catch (error) {
    log.warn(`注册 tools/post-execute 失败：${String(error)}`);
  }

  let disposed = false;

  /* ── 一轮结束的收尾（等价旧栈 langchain 的 settlePlaying + finishWorking） ── */
  /**
   * xi-dialog 在每轮 finally 里调用。
   * 旧栈：任务办完回 idle / 自己玩的一轮压成流水再回 idle / 动作栈清掉。
   * @param {string} sessionId
   */
  const settleTurn = (sessionId) => {
    const key = phoneKeyOf(sessionId);
    // 群里也收尾（20261117：群里能用手机了，状态机就得按群记一份、也要放得下）
    if (!key) return;

    const playing = playSession.isPlaying(key);
    const busy = playSession.isPhoneBusy(key);
    const playingMs = playSession.playingForMs(key);

    // 先释放忙碌标记（下一轮聊天不再排在这轮后面）
    playSession.releaseSession(key);

    /*
     * 插话的挂起到此为止（旧栈 langchain.ts:1643 的 finally clearPause 同款）。
     * 必须无条件清：漏掉的话 isPauseRequested 会一直为真——手机工具永远回「先回话」，
     * 空闲活动也会被 canSelfActivity 永久拦住，看起来就像她「卡住了」。
     */
    playSession.clearPause(key);

    if (!busy) return;

    if (!playing) {
      playSession.finishWorking(key);
      void taskCards.finishTask(key);
      runtime.clearSteps(key);
      return;
    }

    if (playing && !teaching.isTeaching(key)) {
      const startAt = Date.now() - playingMs;
      const steps = runtime.listSteps(key).map((item) => item.label);

      void (async () => {
        try {
          const [seen, sentRows] = await Promise.all([
            browse.recentSeenSince(startAt, 4),
            sent.recent({ since: startAt, limit: 6 }),
          ]);

          const lines = [];
          const titles = [...new Set(seen.map((item) => item.label))];
          if (titles.length > 0) lines.push(`点开看过 ${titles.map((title) => `「${title}」`).join('、')}`);

          const posts = sentRows.filter((item) => item.text);
          if (posts.length > 0) lines.push(`发过 ${posts.map((item) => `「${item.text.slice(0, 80)}」`).join('、')}`);

          if (steps.length > 0) lines.push(`一共动了 ${steps.length} 步，最后是${steps.at(-1)}`);

          if (lines.length > 0) await playJournal.append(key, lines);

          /*
           * 经历层：这一段浏览收工了，留一行「我做过什么」——
           * 点开看过哪几条、动了多少步、玩了多久。发出去的话各自有单独一行，这里不重复列。
           */
          notePhoneRound(noteExperience, {
            minutes: Math.round(playingMs / 60_000),
            titles,
            steps: steps.length,
          });
        } catch (error) {
          log.debug(`玩耍流水写入失败：${String(error)}`);
        }
      })();

      // 固化打断现场：在 clearSteps 之前记「刚才在干嘛」
      const activity = runtime.describeCurrentActivity(key);
      if (activity) void runtime.noteActivity(key, activity);

      playSession.finishPlaying(key);
      runtime.clearSteps(key);
    }
  };

  /*
   * 上下文摘要的缓存（B8）。
   *
   * systemPrompt 的 `text` 是**同步**函数，而任务卡 / 逛过什么都要异步读库，
   * 所以这里先缓存、每分钟刷一次；读失败就留上一份，空着不注入（不占提示词）。
   */
  const hintCache = { taskCard: '', seen: '' };
  const hintKeyOf = () => {
    const qq = ownerQqOf();
    return qq ? `private:${qq}` : '';
  };
  let hintTimer = null;

  async function refreshPhoneHint() {
    const key = hintKeyOf();
    if (!key) return;
    try {
      const [card, seen] = await Promise.all([
        taskCards.brief(key).catch(() => ''),
        browse.seenLines({ limit: 4, withinMs: 6 * 60 * 60_000 }).catch(() => []),
      ]);
      hintCache.taskCard = String(card ?? '');
      hintCache.seen = (seen ?? []).length > 0 ? `【最近点开看过】\n${seen.join('\n')}` : '';
    } catch {
      /* 读不到就沿用上一份 */
    }
  }

  if (enabled) {
    void refreshPhoneHint();
    hintTimer = setInterval(() => void refreshPhoneHint(), 60_000);
    hintTimer.unref?.();
  }

  /* ── 服务：给 xi-dialog / 主动性用的统一出口 ────────────────── */
  const service = {
    get enabled() {
      return enabled && Boolean(controller);
    },
    get ready() {
      return Boolean(controller);
    },
    /** 执行一个动作（给将来 /phone 指令、技能执行器用） */
    step: async (action, sessionId) => controller?.step(action, { sessionId }) ?? null,
    status: () => controller?.status?.() ?? Promise.resolve('手机操控没开。'),
    recordClip: (seconds) => controller?.recordClip?.(seconds) ?? Promise.resolve(null),
    /** 设备句柄（技能执行器直接复用） */
    get device() {
      return controller?.device ?? null;
    },
    /** 这句对手机是什么意思（规则版） */
    classifyIntent: (text, sessionId) => {
      const phoneState = playSession.isPhoneBusy(sessionId)
        ? 'busy'
        : playSession.isPlaying(sessionId)
          ? 'playing'
          : 'idle';
      return classifyPhoneIntentByRule(String(text ?? ''), { phone: phoneState });
    },
    /** 这一轮是她自己的空闲时间（xi-proactive 开轮时调用） */
    markSelfInitiated: (sessionId) => {
      const key = phoneKeyOf(sessionId);
      if (!key) return;
      intents.set(key, { intent: 'play', selfInitiated: true });
    },
    /** xi-dialog 收到私聊消息时调用（含意图 / 喊停 / 教学 / 提问回答） */
    handleIncoming,
    /** 一轮结束时的收尾（释放忙碌 / 收工 / 写玩耍流水） */
    settleTurn,
    /** 这一轮结束时释放「手机忙碌」标记 */
    releaseTurn: (turnId) => playSession.releasePhoneTurn(turnId),
    /** 她自己的玩耍 / 干活状态 */
    playSession,
    teach: teaching,
    runtime,
    social,
    browse,
    sent,
    taskCards,
    playJournal,
    /**
     * 上下文摘要（B8，旧栈 buildMessages 带的那三样）：他派的活 / 玩到哪了 / 逛过什么。
     *
     * 同步返回（宿主 `systemPrompt.context` 的 text 不能 await）；
     * 没有内容时返回空串——宿主会当「没有这一段」，不占提示词。
     * 群里由 xi-context 拦掉（手机是她和橘子的私事）。
     */
    renderHint: () => {
      if (!enabled) return '';
      const key = hintKeyOf();
      if (!key) return '';

      const lines = [];
      if (hintCache.taskCard) lines.push(hintCache.taskCard);

      if (playSession.isPlaying(key)) {
        const minutes = Math.max(1, Math.round(playSession.playingForMs(key) / 60_000));
        const last = runtime.describeLastStep(key);
        lines.push(`【你自己在玩】（已经 ${minutes} 分钟${last ? `；${last}` : ''}）`);
      } else if (playSession.isPhoneBusy(key)) {
        const last = runtime.describeLastStep(key);
        lines.push(`【手上有手机上的活】（${last || '正在做'}）`);
      }

      if (hintCache.seen) lines.push(hintCache.seen);
      if (lines.length === 0) return '';
      return ['【手机】', ...lines].join('\n');
    },
  };

  let disposeService = null;
  try {
    disposeService = ctx.provide('xiPhone', service);
  } catch (error) {
    log.error(`provide('xiPhone') 失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    disposed = true;
    if (hintTimer) clearInterval(hintTimer);
    hintTimer = null;
    try {
      if (typeof disposePrompt === 'function') disposePrompt();
    } catch {
      /* 忽略 */
    }
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
    try {
      if (typeof disposeService === 'function') disposeService();
    } catch {
      /* 忽略 */
    }
    void controller
      ?.close?.()
      ?.catch?.(() => undefined);
  });

  log.info(`xi-phone 已加载 enabled=${enabled} controller=${Boolean(controller)} dir=${recordDir}`);
}

/** 退回上一步 */
async function undoLastStep(sessionId, controller, runtime) {
  const taken = runtime.takeUndo(sessionId);
  if (!taken.ok) return { text: `【退不回去】${taken.reason}`, screen: null };

  const undo = taken.undo;
  const action =
    undo.type === 'key'
      ? { action: 'key', key: undo.key }
      : undo.type === 'clear_input'
        ? { action: 'clear_input' }
        : {
            action: 'swipe',
            direction: undo.direction,
            x: undo.x1,
            y: undo.y1,
            x2: undo.x2,
            y2: undo.y2,
          };

  try {
    const step = await controller.step(action, { sessionId });
    return {
      text: [
        `【已退回一步】刚才那步是「${taken.record.label}」，反向动作：${step.action}`,
        '',
        step.ok ? '' : `反向动作失败：${step.detail}`,
        '【退回后的屏幕】',
        step.screen.text,
      ]
        .filter(Boolean)
        .join('\n'),
      screen: step.screen,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { text: `【退回失败】反向动作没做成：${message}`, screen: null };
  }
}

/** 把截图落盘（UI 会话 / dry-run 用） */
async function saveShot(buffer) {
  const dir = path.join(tmpdir(), 'xi-phone');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `shot-${Date.now()}.png`);
  await writeFile(file, buffer);
  return file;
}

/** 把录像落盘 */
async function saveClip(buffer) {
  const dir = path.join(tmpdir(), 'xi-phone');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `clip-${Date.now()}.mp4`);
  await writeFile(file, buffer);
  return file;
}
