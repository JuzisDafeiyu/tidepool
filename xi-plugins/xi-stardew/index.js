// @ts-check
/**
 * xi-stardew —— 汐玩《星露谷物语》（第一批：文件桥 + 会话）
 *
 * 设计：`md/migrate/星露谷/星露谷.md`；旧实现：`src/stardew/`。
 *
 * 这一批只搬：
 *   - `lib/bridge.js`：读写 `state.json` / `state.seq` / `command.txt` / `chat.jsonl`，
 *     actionId 对齐、回执等待、心跳、状态倒退检测、急停 `data/STV_STOP`、自己说话的回声过滤
 *   - `lib/session.js`：起游戏（`StardewModdingAPI.exe`，注入 `STV_BRIDGE_DIR`）、等桥、自动读档、退出
 *
 * **没搬**：`loop.ts` 连玩循环、index 里的 2 秒轮询（自动读档 / 游戏内聊天叫醒）。
 * 连玩与主动性一起留给批次 5。
 *
 * 默认 `enabled=false`（旧栈 STV_ENABLED=false 同款）：不开就不起进程、不读写桥。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import z from '@deepseek-ai/schemastery';

import { StvBridge } from './lib/bridge.js';
import { StvSession } from './lib/session.js';
import { createStardewTools } from './lib/tools.js';

export const name = 'xi-stardew';

const HERE = path.dirname(fileURLToPath(import.meta.url));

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
  enabled: envBool('STV_ENABLED', false),
  bridgeDir: envStr('STV_BRIDGE_DIR', 'data/stardew/bridge'),
  stopFile: envStr('STV_STOP_FILE', 'data/STV_STOP'),
  actionTimeoutMs: envInt('STV_ACTION_TIMEOUT_MS', 8_000),
  gotoWaitMs: envInt('STV_GOTO_WAIT_MS', 15_000),
  heartbeatTimeoutMs: envInt('STV_HEARTBEAT_TIMEOUT_MS', 30_000),
  gameExe: envStr('STV_GAME_EXE', 'E:\\steam\\steamapps\\common\\Stardew Valley\\StardewModdingAPI.exe'),
  gameDir: envStr('STV_GAME_DIR', 'E:\\steam\\steamapps\\common\\Stardew Valley'),
  saveName: envStr('STV_SAVE_NAME', ''),
};

export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled).description('星露谷总开关（默认关）'),
  bridgeDir: z.string().default(DEFAULTS.bridgeDir).description('桥目录（state.json / command.txt）'),
  stopFile: z.string().default(DEFAULTS.stopFile).description('急停文件'),
  actionTimeoutMs: z.number().default(DEFAULTS.actionTimeoutMs).description('等动作回执多久（毫秒，超时不算失败）'),
  gotoWaitMs: z.number().default(DEFAULTS.gotoWaitMs).description('goto 等真的走到多久（毫秒）'),
  heartbeatTimeoutMs: z.number().default(DEFAULTS.heartbeatTimeoutMs).description('状态多久没更新算卡住（毫秒）'),
  gameExe: z.string().default(DEFAULTS.gameExe).description('StardewModdingAPI.exe'),
  gameDir: z.string().default(DEFAULTS.gameDir).description('游戏目录'),
  saveName: z.string().default(DEFAULTS.saveName).description('存档名（填了就自动读档开房间）'),
});

export const inject = ['xiCore', 'tools'];

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (text) => ctx.logger?.info?.(`[xi-stardew] ${text}`),
    warn: (text) => ctx.logger?.warn?.(`[xi-stardew] ${text}`),
    debug: (text) => ctx.logger?.debug?.(`[xi-stardew] ${text}`),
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
  cfg.gameExe = abs(cfg.gameExe);
  cfg.gameDir = abs(cfg.gameDir);

  const bridge = new StvBridge({
    dir: cfg.bridgeDir,
    stopFile: cfg.stopFile,
    heartbeatTimeoutMs: cfg.heartbeatTimeoutMs,
    logger: log,
    /*
     * 经历层：过天 / 换季由 bridge 在读状态时自己判（她真在游戏里过日子，不靠某个工具动作）。
     * 懒取：xi-memory 可能比这里晚装配，直接 ctx.get 会永远拿到 undefined。
     */
    noteExperience: (entry) => ctx.get?.('xiMemory', false)?.noteExperience?.(entry),
  });
  const session = new StvSession({
    bridge,
    gameExe: cfg.gameExe,
    gameDir: cfg.gameDir,
    saveName: cfg.saveName,
    logger: log,
    noteExperience: (entry) => ctx.get?.('xiMemory', false)?.noteExperience?.(entry),
  });

  // 懒取：xi-dialog 可能比这里晚装配，直接 ctx.get 会永远拿到 undefined（20261104 实测：pc_* 全报「现在没法动电脑」）
  const turns = { get: () => ctx.get?.('xiTurn', false)?.get?.() ?? null };
  const persona = ctx.get?.('xiPersona', false);

  /** @type {null | {tools:Array<()=>void>, dispose:()=>void}} */
  let pack = null;
  if (cfg.enabled === true) {
    pack = createStardewTools({
      bridge,
      session,
      logger: log,
      actionTimeoutMs: cfg.actionTimeoutMs,
      gotoWaitMs: cfg.gotoWaitMs,
      turns,
      ownerQq: Number(core?.ownerQq ?? 0) || 0,
      emitImpact: (score, detail) => persona?.emitImpact?.(score, detail),
      register: (def) => ctx.tools.register(def),
    });
    log.info('星露谷已就绪（11 个 stv_* 工具；连玩循环还没搬）');
  } else {
    log.info('星露谷没开（enabled=false，不注册 stv_* 工具）');
  }

  log.info(
    cfg.enabled === true
      ? '星露谷桥已就绪（文件桥 + 会话）'
      : '星露谷没开（enabled=false）',
  );

  /** 给后面工具 / 连玩循环用的服务 */
  const service = {
    get enabled() {
      return cfg.enabled === true;
    },
    get running() {
      return session.running;
    },
    get inGame() {
      return session.inGame;
    },
    bridge,
    session,
    state: () => bridge.read(),
    alive: () => bridge.alive(),
    run: (command, timeoutMs) => bridge.run(command, timeoutMs ?? cfg.actionTimeoutMs),
    readChats: (sinceMs, limit) => bridge.readChats(sinceMs, limit),
    join: () => session.join(),
    stop: () => session.stop(),
  };
  try {
    ctx.provide?.('xiStardew', service);
  } catch (error) {
    log.warn(`provide('xiStardew') 失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    pack?.dispose?.();
  });
}