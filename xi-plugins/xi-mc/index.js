// @ts-check
/**
 * xi-mc —— 汐玩《我的世界》（第一批：世界管理 + 服务端）
 *
 * 设计：`md/migrate/我的世界/我的世界.md`；旧实现：`src/minecraft/`。
 *
 * 这一批只搬「世界管理」这一小块：
 *   - `lib/worlds.js`：列服务端目录里有哪些世界（读 level.dat，只读）
 *   - `lib/rcon.js`：最小 RCON 客户端（Minecraft 的 Length = payload + 10）
 *   - `lib/server.js`：优雅停服 → 改 level-name / gamemode → 起服；创建 / 切换 / 重置
 *   - `lib/tools.js`：`mc_world_list` / `mc_world_create` / `mc_world_switch` / `mc_world_reset`
 *
 * **没搬**：mineflayer 连接 / 世界快照（`session.ts`）、`actions.ts` 三十多个动作、
 * 其余工具、连玩循环、服务器自动启动。MC 太大，一批一批来。
 *
 * 默认 `enabled=false`：不开就一个 `mc_*` 工具都不注册，也不会停服 / 起服。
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

import { WorldManager } from './lib/worlds.js';
import { McServerManager } from './lib/server.js';
import { McSession } from './lib/session.js';
import { McActions } from './lib/actions.js';
import { McNotes } from './lib/notes.js';
import { createMcWorldTools } from './lib/tools.js';
import { MC_TOOL_PROMPT_HINT } from './lib/prompt.js';

export const name = 'xi-mc';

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
  enabled: envBool('MC_ENABLED', false),
  serverDir: envStr('MC_SERVER_DIR', 'data/minecraft/server'),
  // 等价旧栈 src/config.ts 2963-2965：空则用 Minecraft 自带的 Java 21（官方启动器装的）
  serverJava: envStr('MC_SERVER_JAVA', 'C:\\Users\\you\\AppData\\Roaming\\.minecraft\\runtime\\java-runtime-delta\\bin\\java.exe'),
  rconPort: envInt('MC_RCON_PORT', 25_575),
  rconPassword: envStr('MC_RCON_PASSWORD', ''),
  ownerPlayer: envStr('MC_OWNER_PLAYER', ''),
  worldName: envStr('MC_WORLD_NAME', 'xi'),
  host: envStr('MC_HOST', '127.0.0.1'),
  port: envInt('MC_PORT', 25_565),
  username: envStr('MC_USERNAME', 'Xi'),
  auth: envStr('MC_AUTH', 'offline'),
  version: envStr('MC_VERSION', ''),
  connectTimeoutMs: envInt('MC_CONNECT_TIMEOUT_MS', 30_000),
  reconnectMax: envInt('MC_RECONNECT_MAX', 3),
  stopFile: envStr('MC_STOP_FILE', 'data/MC_STOP'),
  scanRadius: envInt('MC_SCAN_RADIUS', 16),
  eventBuffer: envInt('MC_EVENT_BUFFER', 40),
  gotoTimeoutMs: envInt('MC_GOTO_TIMEOUT_MS', 15_000),
  taskMaxMs: envInt('MC_TASK_MAX_MS', 30_000),
  followDistance: envInt('MC_FOLLOW_DISTANCE', 3),
  noteDir: envStr('MC_NOTE_DIR', 'data/minecraft/notes'),
  noteSessionsMax: envInt('MC_NOTE_SESSIONS_MAX', 30),
};

export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled).description('我的世界总开关（默认关）'),
  serverDir: z.string().default(DEFAULTS.serverDir).description('服务端目录（server.jar / server.properties）'),
  serverJava: z.string().default(DEFAULTS.serverJava).description('服务端用的 java'),
  rconPort: z.number().default(DEFAULTS.rconPort).description('RCON 端口'),
  rconPassword: z.string().default(DEFAULTS.rconPassword).description('RCON 密码（不配就改不了世界）'),
  ownerPlayer: z.string().default(DEFAULTS.ownerPlayer).description('他的游戏 ID（开创造世界时给他 OP）'),
  worldName: z.string().default(DEFAULTS.worldName).description('默认世界名'),
  host: z.string().default(DEFAULTS.host).description('服务器地址'),
  port: z.number().default(DEFAULTS.port).description('服务器端口'),
  username: z.string().default(DEFAULTS.username).description('游戏内 ID'),
  auth: z.string().default(DEFAULTS.auth).description('认证方式 offline / microsoft'),
  version: z.string().default(DEFAULTS.version).description('协议版本（留空自动探测）'),
  connectTimeoutMs: z.number().default(DEFAULTS.connectTimeoutMs).description('进世界超时（毫秒）'),
  reconnectMax: z.number().default(DEFAULTS.reconnectMax).description('掉线最多重连几次'),
  stopFile: z.string().default(DEFAULTS.stopFile).description('急停文件'),
  scanRadius: z.number().default(DEFAULTS.scanRadius).description('快照扫描半径（格，4~32）'),
  eventBuffer: z.number().default(DEFAULTS.eventBuffer).description('事件缓冲最多几条'),
  gotoTimeoutMs: z.number().default(DEFAULTS.gotoTimeoutMs).description('走路的超时（毫秒）'),
  taskMaxMs: z.number().default(DEFAULTS.taskMaxMs).description('单次动作总超时（毫秒）'),
  followDistance: z.number().default(DEFAULTS.followDistance).description('默认跟随距离（格）'),
  noteDir: z.string().default(DEFAULTS.noteDir).description('世界笔记目录'),
  noteSessionsMax: z.number().default(DEFAULTS.noteSessionsMax).description('每次玩的摘要留几条'),
});

export const inject = ['xiCore', 'tools', 'systemPrompt'];

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (text) => ctx.logger?.info?.(`[xi-mc] ${text}`),
    warn: (text) => ctx.logger?.warn?.(`[xi-mc] ${text}`),
    debug: (text) => ctx.logger?.debug?.(`[xi-mc] ${text}`),
  };

  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const repoRoot = core?.paths?.repoRoot ?? path.resolve(HERE, '../..');
  const abs = (value) => {
    const text = String(value ?? '').trim();
    if (!text) return '';
    return path.isAbsolute(text) ? text : path.resolve(repoRoot, text);
  };
  cfg.serverDir = abs(cfg.serverDir);
  cfg.stopFile = abs(cfg.stopFile);
  cfg.noteDir = abs(cfg.noteDir);

  const worlds = new WorldManager({ serverDir: cfg.serverDir, logger: log });
  const server = new McServerManager({
    serverDir: cfg.serverDir,
    javaPath: cfg.serverJava,
    rconPort: cfg.rconPort,
    rconPassword: cfg.rconPassword,
    ownerPlayer: cfg.ownerPlayer,
    logger: log,
  });

  /** 身体：连接与快照。mineflayer 只在真要上号时才加载，没装也不影响插件加载 */
  const persona = ctx.get?.('xiPersona', false);
  /**
   * 经历层：她死在哪、上线、下线、捡到东西 —— 这些以后要能在「前几天玩 MC 干了什么」里翻到。
   * 这里只转发；记忆层没接上（比如加载顺序靠后）就下次再说，不挡上号。
   */
  const memory = ctx.get?.('xiMemory', false);
  const session = new McSession({
    cfg,
    logger: log,
    createBot: async (opts) => {
      const mod = await import('mineflayer');
      return mod.default.createBot(opts);
    },
    emitImpact: (score, detail) => persona?.emitImpact?.(score, detail),
    noteExperience: (entry) => memory?.noteExperience?.(entry),
  });

  /** 动作层：只在真要走路时才加载寻路插件 */
  const notes = new McNotes({ dir: cfg.noteDir, logger: log, sessionsMax: cfg.noteSessionsMax });
  const actions = new McActions({
    session,
    cfg,
    logger: log,
    notes,
    world: cfg.worldName,
    loadPathfinder: async () => {
      const pf = await import('mineflayer-pathfinder');
      const vec = await import('vec3');
      return {
        pathfinder: pf.pathfinder,
        Movements: pf.Movements,
        goals: pf.goals,
        Vec3: vec.Vec3 ?? vec.default,
      };
    },
  });

  /** @type {null | {tools:Array<()=>void>, dispose:()=>void}} */
  let pack = null;
  if (cfg.enabled === true) {
    pack = createMcWorldTools({
      worlds,
      server,
      session,
      actions,
      notes,
      world: cfg.worldName,
      logger: log,
      turns: { get: () => ctx.get?.('xiTurn', false)?.get?.() ?? null },
      ownerQq: Number(core?.ownerQq ?? 0) || 0,
      // 20261107：喊停标记要看 data/PLAY_STOP，得知道自己的急停文件在哪
      stopFile: cfg.stopFile,
      register: (def) => ctx.tools.register(def),
    });
    log.info('我的世界已就绪（世界管理 + 连接 + 动作 + 说话；连玩循环还没搬）');

    /*
     * 玩法提示（等价旧栈 `MC_TOOL_PROMPT_HINT`）：怎么在游戏里活着——别垂直挖、镐档位、
     * 光照刷怪、掉落物 5 分钟消失这些。只在私聊 / UI 会话出现，群里不给（群里不玩游戏）。
     */
    let disposePrompt = null;
    try {
      disposePrompt = minePromptContext(ctx, {
        name: 'xi:mc',
        order: 509,
        required: false,
        text: (context) => {
          try {
            const sessionId = context?.agent?.session?.id ?? '';
            const scope = ctx.get?.('xiMemory', false)?.scopeOfSession?.(sessionId) ?? 'private';
            if (ctx.get?.('xiMemory', false)?.isGroupScope?.(scope)) return '';
            return MC_TOOL_PROMPT_HINT;
          } catch {
            return '';
          }
        },
      });
      log.info('我的世界玩法提示已注册（只在私聊 / UI 会话出现）');
    } catch (error) {
      log.warn(`我的世界玩法提示注册失败：${String(error)}`);
    }
    ctx.on?.('dispose', () => {
      try {
        if (typeof disposePrompt === 'function') disposePrompt();
      } catch {
        /* 忽略 */
      }
    });
  } else {
    log.info('我的世界没开（enabled=false，不注册 mc_* 工具，也不停服 / 起服）');
  }

  const service = {
    get enabled() {
      return cfg.enabled === true;
    },
    worlds,
    server,
    session,
    actions,
    notes,
    world: cfg.worldName,
    get connected() {
      return session.connected;
    },
    snapshot: () => session.snapshot(),
    brief: () => session.brief(),
    connect: (overrides) => session.connect(overrides),
    disconnect: (reason) => session.disconnect(reason),
    listWorlds: () => worlds.list(),
    describeWorlds: async () => worlds.describe(await worlds.list()),
    isUp: () => server.isUp(),
    createWorld: (name, mode) => server.createWorld(name, mode),
    switchWorld: (name) => server.switchWorld(name),
    resetWorld: (name) => server.resetWorld(name),
  };
  try {
    ctx.provide?.('xiMc', service);
  } catch (error) {
    log.warn(`provide('xiMc') 失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    pack?.dispose?.();
  });
}