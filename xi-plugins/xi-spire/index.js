// @ts-check
/**
 * xi-spire —— 汐玩《杀戮尖塔》（第一批：身体 + 手脚 + 13 个工具）
 *
 * 设计：`md/migrate/杀戮尖塔/杀戮尖塔.md`；旧实现：`src/spire/`。
 *
 * 这一批只搬：
 *   - `lib/session.js`：启动 / 停止游戏（ModTheSpire + CommunicationMod），读 state.json / state.seq，
 *     写 command.txt 等新状态，急停文件 `data/STS_STOP`
 *   - `lib/actions.js`：把「想干什么」翻成 CommunicationMod 命令
 *   - `lib/tools.js`：sts_join / leave / look / status / start / play / end_turn / choose /
 *     potion / proceed / return / key / click
 *   - `lib/format.js`：状态 → 她好读的文本
 *
 * **没搬**：`src/spire/loop.ts` 那套「连玩循环」（自动看局面 → 调模型 → 出牌 → 继续），
 * 它和批次 5「主动性/作息」绑在一起，等那一批重做，不在这里顺手造。
 *
 * 默认 `enabled=false`（旧栈 STS_ENABLED=false 同款）：不开就一个 sts_* 工具都不注册，
 * 也不启动任何进程。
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

import z from '@deepseek-ai/schemastery';

import { SpireSession } from './lib/session.js';
import { SpireActions } from './lib/actions.js';
import { STS_TOOL_PROMPT_HINT } from './lib/format.js';
import { createSpireTools } from './lib/tools.js';

export const name = 'xi-spire';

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
const envStr = (key, fallback) => {
  const raw = process.env[key];
  return raw === undefined ? fallback : String(raw).trim();
};

const DEFAULTS = {
  enabled: envBool('STS_ENABLED', false),
  gameDir: envStr('STS_GAME_DIR', 'E:\\steam\\steamapps\\common\\SlayTheSpire'),
  javaPath: envStr('STS_JAVA', 'E:\\steam\\steamapps\\common\\SlayTheSpire\\jre\\bin\\java.exe'),
  mods: envStr('STS_MODS', 'basemod,CommunicationMod'),
  bridgeDir: envStr('STS_BRIDGE_DIR', 'data/spire/bridge'),
  stopFile: envStr('STS_STOP_FILE', 'data/STS_STOP'),
  startTimeoutMs: envInt('STS_START_TIMEOUT_MS', 120_000),
  commandTimeoutMs: envInt('STS_COMMAND_TIMEOUT_MS', 15_000),
};

export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled).description('杀戮尖塔总开关（默认关）'),
  gameDir: z.string().default(DEFAULTS.gameDir).description('游戏目录（ModTheSpire.jar 所在）'),
  javaPath: z.string().default(DEFAULTS.javaPath).description('游戏自带 java.exe'),
  mods: z.string().default(DEFAULTS.mods).description('要启用的 mod（逗号分隔）'),
  bridgeDir: z.string().default(DEFAULTS.bridgeDir).description('桥目录（state.json / command.txt）'),
  stopFile: z.string().default(DEFAULTS.stopFile).description('急停文件'),
  startTimeoutMs: z.number().default(DEFAULTS.startTimeoutMs).description('等桥就绪最多多久（毫秒）'),
  commandTimeoutMs: z.number().default(DEFAULTS.commandTimeoutMs).description('一条命令等新状态多久（毫秒）'),
});

export const inject = ['tools', 'xiCore', 'systemPrompt'];

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (text) => ctx.logger?.info?.(`[xi-spire] ${text}`),
    warn: (text) => ctx.logger?.warn?.(`[xi-spire] ${text}`),
    debug: (text) => ctx.logger?.debug?.(`[xi-spire] ${text}`),
  };

  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const repoRoot = core?.paths?.repoRoot ?? path.resolve(HERE, '../..');
  const abs = (value) => {
    const text = String(value ?? '').trim();
    if (!text) return '';
    return path.isAbsolute(text) ? text : path.resolve(repoRoot, text);
  };
  cfg.bridgeDir = abs(cfg.bridgeDir);
  cfg.stopFile = abs(cfg.stopFile);
  cfg.gameDir = abs(cfg.gameDir);
  cfg.javaPath = abs(cfg.javaPath);

  const ownerQq = Number(core?.ownerQq ?? 0) || 0;
  // 懒取：xi-dialog 可能比这里晚装配，直接 ctx.get 会永远拿到 undefined（20261104 实测：pc_* 全报「现在没法动电脑」）
  const turns = { get: () => ctx.get?.('xiTurn', false)?.get?.() ?? null };

  /**
   * 经历层：开局 / 进新一幕 / 死 / 通关 / 关游戏 —— 以后她翻「前几天打到哪」才翻得到。
   * 这里只转发；记忆层没接上（加载顺序靠后）就什么都不记，不挡她玩。
   */
  const noteExperience = (entry) => ctx.get?.('xiMemory', false)?.noteExperience?.(entry);

  const session = new SpireSession({ cfg, logger: log, noteExperience });
  const actions = new SpireActions({ session, logger: log });

  /** @type {null | {tools:Array<()=>void>, dispose:()=>void}} */
  let pack = null;
  if (cfg.enabled === true) {
    pack = createSpireTools({
      cfg,
      logger: log,
      session,
      actions,
      turns,
      ownerQq,
      noteExperience,
      register: (def) => ctx.tools.register(def),
    });
    log.info('杀戮尖塔已就绪（13 个 sts_* 工具；连玩循环还没搬）');
  } else {
    log.info('杀戮尖塔没开（enabled=false，不注册 sts_* 工具）');
  }

  /* 提示词：只在开着、且不是群聊时注入 */
  let disposePrompt = null;
  try {
    disposePrompt = minePromptContext(ctx, {
      name: 'xi:spire',
      order: 507,
      required: false,
      text: (context) => {
        try {
          if (cfg.enabled !== true) return '';
          const scope = ctx.get?.('xiMemory', false)?.scopeOfSession?.(context?.agent?.session?.id ?? '') ?? 'private';
          if (ctx.get?.('xiMemory', false)?.isGroupScope?.(scope)) return '';
          return STS_TOOL_PROMPT_HINT;
        } catch {
          return '';
        }
      },
    });
    log.info('杀戮尖塔提示词已注册（只在私聊 / UI 会话出现）');
  } catch (error) {
    log.warn(`杀戮尖塔提示词注册失败：${String(error)}`);
  }

  const service = {
    get enabled() {
      return cfg.enabled === true;
    },
    get running() {
      return session.running;
    },
    session,
    actions,
    state: () => session.state(),
    brief: () => session.brief(),
    stop: () => session.stop(),
  };
  try {
    ctx.provide?.('xiSpire', service);
  } catch (error) {
    log.warn(`provide('xiSpire') 失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof disposePrompt === 'function') disposePrompt();
    } catch {
      // 忽略
    }
    pack?.dispose?.();
    // 不在这里杀游戏：她可能正开着，宿主退出不该替她关游戏
  });
}