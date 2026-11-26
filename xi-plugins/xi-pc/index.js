// @ts-check
/**
 * xi-pc —— 汐的电脑操控（Windows 本机，不是模拟器）
 *
 * 设计：`md/migrate/电脑/电脑.md`；旧实现：`src/pc/`（等价搬运，行为不改）。
 *
 * 已接：
 *   看得见 —— pc_screenshot / pc_show / pc_window / pc_clipboard / pc_info / pc_resources / pc_stop
 *   能动手 —— pc_act（一步一个键鼠动作）
 *   Computer Use —— pc_use_computer（截图 → 模型决定下一步 → 做一个动作 → 再看，最多 15 步）
 *
 * **还没接**：pc_open（开程序）、pc_browser（专用 Chrome + CDP）、pc_ide（WebStorm）、
 * pc_media（音量 / 播放键）。提示词里不许提。
 *
 * 默认 `enabled=false`（旧栈 PC_CONTROL_ENABLED=false 同款）；
 * computer use 再单独一个开关（`computerUseEnabled`，默认关）——它慢、花图片 token，
 * 而且要宿主有 `llm` + `attachments` 才成立。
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
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import z from '@deepseek-ai/schemastery';

import { PcScreenCapture } from './lib/screen.js';
import { PcWindows } from './lib/windows.js';
import { PcInput } from './lib/input.js';
import { PcApps } from './lib/apps.js';
import { PcBrowser } from './lib/browser.js';
import { PcGuard } from './lib/guard.js';
import { PcAudit } from './lib/audit.js';
import { readResources, renderResources } from './lib/resources.js';
import { buildPcPromptHint } from './lib/prompt.js';
import { COMPUTER_USE_SYSTEM_PROMPT } from './lib/computer-use.js';
import { createPcTools } from './lib/tools.js';

export const name = 'xi-pc';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 旧 `.env` 键同名兜底（AGENTS 1.3）：patch 里显式配了就以 patch 为准 */
const envBool = (key, fallback) => {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  return /^(1|true|yes|on)$/i.test(String(raw).trim());
};
const envInt = (key, fallback) => {
  const value = Number(process.env[key]);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
};
const envList = (key, fallback) => {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  const list = String(raw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length > 0 ? list : fallback;
};
const envStr = (key, fallback) => {
  const raw = process.env[key];
  return raw === undefined ? fallback : String(raw).trim();
};

/** 默认能开的程序（旧 `.env` 键 PC_APP_WHITELIST 同名） */
const DEFAULT_APPS = ['notepad', 'calc', 'mspaint', 'explorer', 'msedge', 'chrome', 'firefox', 'code', 'webstorm', 'wechat', 'qq'];

/** 配置 schema：UI 面板里改 */
const DEFAULTS = {
  enabled: envBool('PC_CONTROL_ENABLED', false),
  stepTimeoutMs: envInt('PC_STEP_TIMEOUT_MS', 30_000),
  taskTimeoutMs: envInt('PC_TASK_TIMEOUT_MS', 300_000),
  auditEnabled: envBool('PC_AUDIT_ENABLED', true),
  auditKeepDays: envInt('PC_AUDIT_KEEP_DAYS', 30),
  actionRateLimit: envInt('PC_ACTION_RATE_LIMIT', 30),
  rateWindowSec: envInt('PC_RATE_WINDOW_SEC', 60),
  stopFile: process.env.PC_STOP_FILE?.trim() || 'data/PC_STOP',
  shotDir: process.env.PC_SHOT_DIR?.trim() || 'data/pc/shots',
  auditDir: process.env.PC_AUDIT_DIR?.trim() || 'data/pc/audit',
  scriptPath: '',
  computerUseEnabled: envBool('PC_COMPUTER_USE_ENABLED', false),
  computerUseMaxSteps: envInt('PC_COMPUTER_USE_MAX_STEPS', 15),
  appWhitelist: envList('PC_APP_WHITELIST', DEFAULT_APPS).map((item) => item.toLowerCase()),
  pathWhitelist: envList('PC_PATH_WHITELIST', [os.homedir()]),
  mediaPerMinute: envInt('PC_MEDIA_PER_MINUTE', 20),
  browserEnabled: envBool('PC_BROWSER_ENABLED', true),
  browserExecutable: envStr('PC_BROWSER_EXECUTABLE', ''),
  browserPort: envInt('PC_BROWSER_CDP_PORT', 9222),
  browserCdpUrl: envStr('PC_BROWSER_CDP_URL', ''),
  browserUserDataDir: envStr('PC_BROWSER_USER_DATA_DIR', 'data/pc/chrome'),
  browserHeadless: envBool('PC_BROWSER_HEADLESS', false),
  browserTimeoutMs: envInt('PC_BROWSER_TIMEOUT_MS', 15_000),
  browserSearchEngine: envStr('PC_BROWSER_SEARCH_ENGINE', 'bing').toLowerCase(),
  browserMaxText: envInt('PC_BROWSER_MAX_TEXT', 6_000),
};

export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled).description('电脑操控总开关（默认关）'),
  stepTimeoutMs: z.number().default(DEFAULTS.stepTimeoutMs).description('单条 PowerShell 动作超时（毫秒）'),
  taskTimeoutMs: z.number().default(DEFAULTS.taskTimeoutMs).description('单次工具调用整体超时（毫秒）'),
  auditEnabled: z.boolean().default(DEFAULTS.auditEnabled).description('写本地审计流水'),
  auditKeepDays: z.number().default(DEFAULTS.auditKeepDays).description('审计 / 截图保留几天'),
  actionRateLimit: z.number().default(DEFAULTS.actionRateLimit).description('一个窗口内最多几个动作'),
  rateWindowSec: z.number().default(DEFAULTS.rateWindowSec).description('频率窗口（秒）'),
  stopFile: z.string().default(DEFAULTS.stopFile).description('熔断文件'),
  shotDir: z.string().default(DEFAULTS.shotDir).description('截图目录'),
  auditDir: z.string().default(DEFAULTS.auditDir).description('审计目录'),
  scriptPath: z.string().default(DEFAULTS.scriptPath).description('pc-agent.ps1 路径（留空 = 插件自带）'),
  computerUseEnabled: z
    .boolean()
    .default(DEFAULTS.computerUseEnabled)
    .description('Computer Use 多步循环（慢、花图片 token；默认关）'),
  computerUseMaxSteps: z
    .number()
    .default(DEFAULTS.computerUseMaxSteps)
    .description('Computer Use 一次最多几步（1~15）'),
  appWhitelist: z.array(z.string()).default(DEFAULTS.appWhitelist).description('允许打开的程序名'),
  pathWhitelist: z.array(z.string()).default(DEFAULTS.pathWhitelist).description('允许打开文件的目录'),
  mediaPerMinute: z.number().default(DEFAULTS.mediaPerMinute).description('媒体键一分钟最多几次'),
  browserEnabled: z.boolean().default(DEFAULTS.browserEnabled).description('专用 Chrome 浏览器通道'),
  browserExecutable: z.string().default(DEFAULTS.browserExecutable).description('Chrome / Edge 的 exe（留空自动找）'),
  browserPort: z.number().default(DEFAULTS.browserPort).description('CDP 调试端口'),
  browserCdpUrl: z.string().default(DEFAULTS.browserCdpUrl).description('外部 CDP 地址（填了只连不启）'),
  browserUserDataDir: z.string().default(DEFAULTS.browserUserDataDir).description('专用浏览器数据目录'),
  browserHeadless: z.boolean().default(DEFAULTS.browserHeadless).description('无头模式'),
  browserTimeoutMs: z.number().default(DEFAULTS.browserTimeoutMs).description('浏览器动作超时（毫秒）'),
  browserSearchEngine: z.string().default(DEFAULTS.browserSearchEngine).description('搜索引擎 bing / baidu'),
  browserMaxText: z.number().default(DEFAULTS.browserMaxText).description('读正文最多多少字'),
});

// 权限门要读本轮上下文（xiTurn 由 xi-dialog 提供）；不 inject 时 ctx.get 拿不到
export const inject = ['tools', 'xiCore', 'systemPrompt', 'xiTurn'];

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (text) => ctx.logger?.info?.(`[xi-pc] ${text}`),
    warn: (text) => ctx.logger?.warn?.(`[xi-pc] ${text}`),
    debug: (text) => ctx.logger?.debug?.(`[xi-pc] ${text}`),
  };

  const cfg = {
    ...DEFAULTS,
    ...(config ?? {}),
  };

  const repoRoot = core?.paths?.repoRoot ?? path.resolve(HERE, '../..');
  const abs = (value) => {
    const text = String(value ?? '').trim();
    if (!text) return '';
    return path.isAbsolute(text) ? text : path.resolve(repoRoot, text);
  };
  cfg.stopFile = abs(cfg.stopFile);
  cfg.shotDir = abs(cfg.shotDir);
  cfg.auditDir = abs(cfg.auditDir);
  cfg.browserUserDataDir = abs(cfg.browserUserDataDir);
  cfg.scriptPath = String(cfg.scriptPath ?? '').trim();

  const ownerQq = Number(core?.ownerQq ?? 0) || 0;
  /** 本轮会话上下文（谁发的 / 私聊还是群）；没有就不猜 */
  // 懒取：xi-dialog 可能比这里晚装配，直接 ctx.get 会永远拿到 undefined（20261104 实测：pc_* 全报「现在没法动电脑」）
  const turns = {
    get: () => {
      try {
        const viaCtx = ctx.get?.('xiTurn', false)?.get?.();
        if (viaCtx) return viaCtx;
      } catch { /* 没 inject 会抛，走兜底 */ }
      return (globalThis)[Symbol.for('xi.turn')]?.get?.() ?? null;
    },
  };
  /** 手机服务（可选）：共用「他喊停」的标记 */
  const phone = ctx.get?.('xiPhone', false);
  /** Computer Use 要的两件：截图存附件 + 一次视觉模型调用 */
  const llm = ctx.get?.('llm', false);
  const attachments = ctx.get?.('attachments', false);
  const persona = ctx.get?.('xiPersona', false);

  const screen = new PcScreenCapture({ cfg, logger: log });
  const windows = new PcWindows({ cfg, logger: log });
  const input = new PcInput({ cfg, logger: log });
  const apps = new PcApps({ cfg, logger: log });
  const browser = new PcBrowser({ cfg, logger: log });
  const guard = new PcGuard({ cfg, logger: log, phone });
  const audit = new PcAudit({ cfg, logger: log });

  const canUseComputer =
    cfg.computerUseEnabled === true && Boolean(llm?.stream) && Boolean(attachments?.saveImage);

  /** 把截图 + 一句任务交给当前模型，拿回「下一步做什么」 */
  const callPlannerModel = async (messages) => {
    if (!llm?.stream) throw new Error('宿主没有 llm 服务');
    const selection = ctx.get?.('agentDefaultModel', false)?.currentSelection?.() ?? {};
    const provider = String(selection.provider ?? '').trim();
    const model = String(selection.model ?? '').trim();
    if (!provider || !model) throw new Error('还没有配置模型');

    let out = '';
    for await (const chunk of llm.stream({
      provider,
      model,
      system: COMPUTER_USE_SYSTEM_PROMPT,
      messages,
      temperature: 0.1,
      maxTokens: 1200,
    })) {
      if (chunk?.type === 'text-delta' && chunk?.text) out += chunk.text;
    }
    return out;
  };

  /** 把他的屏幕截图发到 QQ 私聊；dry-run 时如实说没真发 */
  const share = async (sessionId, png, caption) => {
    if (!(ownerQq > 0)) return { ok: false, reason: '还不知道你的 QQ 号，发不出去' };

    const onebot = ctx.get?.('xiOnebot', false);
    if (!onebot?.sendPrivateMsg) return { ok: false, reason: '发送通道还没就绪' };

    const dryRun = onebot.status?.().dryRun === true;
    /** @type {any[]} */
    const segments = [];
    if (caption) segments.push({ type: 'text', data: { text: caption } });
    segments.push({ type: 'image', data: { file: `base64://${png.toString('base64')}` } });

    try {
      await onebot.sendPrivateMsg(ownerQq, segments);
      return { ok: true, dryRun };
    } catch (error) {
      log.warn(`电脑截图发送失败：${String(error)}`);
      return { ok: false, reason: String(error?.message ?? error) };
    }
  };

  /**
   * 界面会话的「他刚说过话」兜底（20261117 橘子让放宽的）。
   *
   * 为什么需要：他在界面里跟她说话时不经过 xi-dialog，xiTurn 是空的，
   * pc_* 一律回「现在没法动电脑」。这里只听 session/event 的 user/message，
   * 而且**只认界面会话**（`session-<uuid>`）：她自己的 `self:` / `xi-resume:` 那一轮不算，
   * 否则等于她自己独处时也能碰电脑，那条边界就破了。
   */
  let recentHuman = { sessionId: '', at: 0 };
  try {
    ctx.on?.('session/event', (evtSession, event) => {
      if (event?.type !== 'user/message') return;
      const id = String(evtSession?.id ?? '');
      if (!/^session-[0-9a-f-]{16,}$/i.test(id)) return;
      recentHuman = { sessionId: id, at: Date.now() };
    });
  } catch (error) {
    log.warn(`界面会话兜底没挂上（电脑工具只能在 QQ 私聊里用）：${String(error)}`);
  }
  /** 5 分钟内他说过话的界面会话；过期就不认（别让几分钟前的「在」一直有效） */
  const pcRecentHuman = () => (Date.now() - recentHuman.at <= 5 * 60_000 ? recentHuman : null);

  const promptHint = buildPcPromptHint({
    act: true,
    open: true,
    media: true,
    browser: cfg.browserEnabled === true,
    computerUse: canUseComputer,
    maxSteps: cfg.computerUseMaxSteps,
  });

  /** 注册工具（总开关关着就一个都不挂：旧栈同款） */
  let tools = null;
  if (cfg.enabled === true) {
    tools = createPcTools({
      cfg,
      logger: log,
      screen,
      windows,
      input,
      apps,
      browser: cfg.browserEnabled === true ? browser : undefined,
      guard,
      audit,
      turns,
      ownerQq,
      recentHuman: pcRecentHuman,
      share,
      computerUse: canUseComputer,
      attachments,
      callModel: callPlannerModel,
      maxSteps: cfg.computerUseMaxSteps,
      mediaPerMinute: cfg.mediaPerMinute,
      emitImpact: (score, detail) => persona?.emitImpact?.(score, detail),
      readResources: () => readResources(log),
      renderResources,
      register: (def) => ctx.tools.register(def),
    });
    log.info(
      `电脑操控已就绪（看得见 + pc_act${canUseComputer ? ' + computer use' : ''}；浏览器 / IDE / 媒体键未接）`,
    );
    if (cfg.computerUseEnabled === true && !canUseComputer) {
      log.warn('Computer Use 没挂：缺宿主 llm / attachments，或模型还没配置');
    }
  } else {
    log.info('电脑操控没开（enabled=false，不注册 pc_* 工具）');
  }

  /* 使用说明：只在开着、且不是群聊时注入；没接的工具不提 */
  let disposePrompt = null;
  try {
    disposePrompt = minePromptContext(ctx, {
      name: 'xi:pc',
      order: 506,
      required: false,
      text: (context) => {
        try {
          if (cfg.enabled !== true) return '';
          const scope = ctx.get?.('xiMemory', false)?.scopeOfSession?.(context?.agent?.session?.id ?? '') ?? 'private';
          if (ctx.get?.('xiMemory', false)?.isGroupScope?.(scope)) return '';
          return promptHint;
        } catch {
          return '';
        }
      },
    });
    log.info('电脑操控提示词已注册（只在私聊 / UI 会话出现）');
  } catch (error) {
    log.warn(`电脑操控提示词注册失败：${String(error)}`);
  }

  /* 启动时清一次过期审计与截图 */
  void audit.cleanup().catch((error) => log.warn(`审计清理失败：${String(error)}`));

  /** 给别的插件用的服务（她的空闲时间以后要用它看屏幕 / 资源） */
  const service = {
    get enabled() {
      return cfg.enabled === true;
    },
    get ready() {
      return Boolean(tools);
    },
    capture: () => screen.capture(),
    windows: () => windows.list(),
    foreground: (timeoutMs) => windows.foreground(timeoutMs),
    processes: (filter) => windows.processes(filter),
    input,
    apps,
    browser,
    get computerUse() {
      return canUseComputer;
    },
    resources: () => readResources(log),
    describe: async () => renderResources(await readResources(log)),
    guard,
    audit,
  };
  try {
    ctx.provide?.('xiPc', service);
  } catch (error) {
    log.warn(`provide('xiPc') 失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof disposePrompt === 'function') disposePrompt();
    } catch {
      // 忽略
    }
    tools?.dispose?.();
  });

  /*
   * 契约里没有暴露「脚本在不在」的检查入口；第一次调工具时会给出明确报错。
   * 启动时只把路径算好，少做一次 fs 探测（沙盒里 repoRoot 可能还没有 data/）。
   */
}