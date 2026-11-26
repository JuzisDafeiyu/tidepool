// @ts-check
/**
 * xi-core —— 汐迁移「批次 1」：所有 xi-* 插件的地基。
 *
 * 只做四件事，别的什么都不做：
 *   1. 配置：插件 config > 环境变量 > 默认值（三层，键名与旧 `.env` 尽量同名，见设计文档 1.3）；
 *   2. 路径：把 `data/` 下汐要用的目录算出来，**一律显式绝对路径**（宿主 cwd 是启动目录，不是仓库根）；
 *   3. 日志：写 `data/xi-logs/xi-YYYYMMDD.log`，同时打宿主 logger；
 *   4. 服务：`ctx.provide('xiCore', …)`，并提供退出钩子（`ctx.on('dispose')` 时 flush）。
 *
 * 约束（设计文档 5.0 实测）：
 *   - 零外部 import（profile 侧解析不到 `@deepseek-ai/*`）；
 *   - 不在 apply 里同步取业务服务（服务晚到 ~1s），这里只依赖 `timer`；
 *   - 不写任何业务数据，不连 Mongo，不发 QQ 消息。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { createRateLimiter, createStreamGuard } from './lib/rate.js';
import { createGpuLock } from './lib/gpu-lock.js';
import { loadEnvFile } from './lib/env.js';

export const name = 'xi-core';

export const inject = ['timer'];

/**
 * 自动探测仓库根：本文件在 <repo>/xi-plugins/xi-core/index.js，
 * 向上两级就是仓库根。这样换电脑/换克隆路径都不用改配置。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUTO_REPO_ROOT = path.resolve(HERE, '../..');

/*
 * 读仓库根的 `.env`（**模块加载时就读，不是 apply 里**）。
 * 旧栈靠 dotenv；新栈原来根本不读，`STEAM_API_KEY` / `MUSIC_ENABLED` 明明写在 `.env` 里，
 * 新栈却一直「没配」（20261103 用户问「key 不是给过吗」才查出来）。
 * 必须在别的插件模块被 import 之前生效：很多插件的 Config 默认值是
 * `process.env.XXX` 在模块顶层算出来的，apply 再读就晚了。xi-core 在 bundle 里排第一。
 */
const ENV_FILE = path.join(process.env.XI_REPO_ROOT || AUTO_REPO_ROOT, '.env');
const ENV_RESULT = loadEnvFile({ file: ENV_FILE });

/** 配置 schema（Schemastery）：dsh UI 的「插件配置」表单靠它渲染 */
export const Config = z.object({
  repoRoot: z.string().default(AUTO_REPO_ROOT).description('仓库根（旧栈的数据都在它下面的 data/）'),
  ownerQq: z.string().default('').description('橘子 QQ（她主动找你 / 报失败时发给谁）；换人换号只改这里'),
  dryRun: z.boolean().default(true).description('只收不发：回复落 data/xi-dryrun，不真发 QQ'),
  logLevel: z.union(['debug', 'info', 'warn', 'error']).default('info').description('日志级别'),
  llmRpm: z.number().default(60).description('模型服务硬上限：每分钟请求数（用户 20261103 定，不许超）'),
  llmTpm: z.number().default(1_000_000).description('模型服务硬上限：每分钟 token 数（输入+输出）'),
  llmReserveRatio: z.number().default(0.1).description('安全余量（适配器内部重试会让服务端多看到几次请求）'),
  llmMaxWaitMs: z.number().default(20_000).description('排队最多等多久；超了就放行并记 warn'),
  llmRateEnabled: z.boolean().default(true).description('模型限速开关（关掉只用于排障）'),
});

/** 本插件确实依赖的宿主服务（缺了就不加载，避免半残运行） */

/** 默认配置：全部可以用插件 config 覆盖 */
const DEFAULTS = {
  /** 仓库根（旧栈的数据都在它下面的 data/），默认从插件位置自动推导 */
  repoRoot: AUTO_REPO_ROOT,
  /** 橘子 QQ：插件配置 > 旧 .env OWNER_QQ > 空 */
  ownerQq: '',
  /** 干跑目录：批次 1 起新栈「只收不发」的回执落到这里 */
  dryRun: true,
  /** 日志级别：debug | info | warn | error */
  logLevel: 'info',
};

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/** 环境变量覆盖（键名与旧 .env 保持同名；宿主自带 DSH_* 前缀不要碰，见设计文档 5.0-10） */
function fromEnv() {
  const out = {};
  if (process.env.XI_REPO_ROOT) out.repoRoot = process.env.XI_REPO_ROOT;
  if (process.env.OWNER_QQ) out.ownerQq = process.env.OWNER_QQ;
  if (process.env.XI_LOG_LEVEL) out.logLevel = process.env.XI_LOG_LEVEL;
  if (process.env.XI_DRY_RUN !== undefined) out.dryRun = process.env.XI_DRY_RUN !== 'false';
  return out;
}

export function apply(ctx, config) {
  /*
   * 先把仓库根的 `.env` 补进 process.env（只补缺）——**必须在任何插件读环境变量之前**。
   * 旧栈靠 dotenv，新栈原来根本不读：`STEAM_API_KEY` / `MUSIC_ENABLED` 明明写在 `.env` 里，
   * 新栈却一直是「没配」（20261103 用户问「key 我不是给过吗」时才查出来）。
   */

  // ── 1. 配置：默认 < 环境变量 < 插件 config ────────────────────────────
  const cfg = { ...DEFAULTS, ...fromEnv(), ...(config ?? {}) };
  /*
   * dryRun 特殊：schema 的 `default(true)` 会让 config 永远带上 true，
   * 于是环境变量里显式写的 XI_DRY_RUN=false 被冲掉（20261102 实测：切主演练时关不掉）。
   * 迁移期口径（AGENTS 1.3）：显式设了旧键就听旧键 —— 默认仍然是「只收不发」，不会误发。
   */
  if (process.env.XI_DRY_RUN !== undefined) cfg.dryRun = process.env.XI_DRY_RUN !== 'false';
  /*
   * 同一类坑（20261103）：schema 的 `default(...)` 也会把 `repoRoot` / `ownerQq` / `logLevel`
   * 的 env 覆盖冲掉——`XI_REPO_ROOT` 设了却没生效，沙盒测试会直接写进她真实的 `data/`。
   * 口径同 dryRun：**显式设了环境变量就听环境变量**（迁移期不引入新依赖）。
   */
  if (process.env.XI_REPO_ROOT) cfg.repoRoot = process.env.XI_REPO_ROOT;
  if (process.env.OWNER_QQ) cfg.ownerQq = process.env.OWNER_QQ;
  if (process.env.XI_LOG_LEVEL) cfg.logLevel = process.env.XI_LOG_LEVEL;
  // 限速口径可以用环境变量临时压一下（排障 / 真机压测用），schema default 同样会冲掉它
  if (process.env.XI_LLM_RPM) cfg.llmRpm = Number(process.env.XI_LLM_RPM) || cfg.llmRpm;
  if (process.env.XI_LLM_TPM) cfg.llmTpm = Number(process.env.XI_LLM_TPM) || cfg.llmTpm;
  if (process.env.XI_LLM_MAX_WAIT_MS) cfg.llmMaxWaitMs = Number(process.env.XI_LLM_MAX_WAIT_MS) || cfg.llmMaxWaitMs;
  const level = LEVELS[cfg.logLevel] ?? LEVELS.info;

  const paths = {
    repoRoot: path.resolve(cfg.repoRoot),
    dataRoot: path.resolve(cfg.repoRoot, 'data'),
    dryRunDir: path.resolve(cfg.repoRoot, 'data', 'xi-dryrun'),
    logDir: path.resolve(cfg.repoRoot, 'data', 'xi-logs'),
  };

  /*
   * 护栏（20261103 事故后补）：dryRun 开着、沙盒却在**代码仓库里面**时，dsh 的会话
   * 仍会落进她真实的 workspace（会话是按 workspace 存的，不看 dataRoot）。
   * 这里喊一嗓子，别让人以为「指到 data/tmp 就隔离了」。
   */
  try {
    const codeRepo = path.resolve(import.meta.dirname, '..', '..');
    const rel = path.relative(codeRepo, paths.repoRoot);
    if (cfg.dryRun && rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      // eslint-disable-next-line no-console
      console.warn(
        `[xi-core] ⚠️ dry-run 的沙盒在仓库里面（${paths.repoRoot}）：dsh 会话会写进真实 workspace，` +
          '沙盒请指到仓库外（例如 %TEMP%\\xi-sandbox-xxx）',
      );
    }
  } catch {
    /* 护栏本身不许影响加载 */
  }

  // ── 2. 目录：不存在就建（只建空目录，不写业务数据） ──────────────────
  const ensured = [];
  for (const dir of [paths.dataRoot, paths.logDir, paths.dryRunDir]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      ensured.push(dir);
    } catch (error) {
      // 建不出来不是致命错误，但必须留痕，后面写日志会再失败一次就说明配置错了
      ctx.logger?.warn?.(`[xi-core] 无法创建目录 ${dir}: ${String(error)}`);
    }
  }

  // ── 3. 日志：文件 + 宿主 logger ──────────────────────────────────────
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (d = new Date()) =>
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

  const logFile = () => {
    const d = new Date();
    return path.join(paths.logDir, `xi-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.log`);
  };

  const write = (lvl, text) => {
    if (LEVELS[lvl] < level) return;
    const line = `[${stamp()}] ${lvl.toUpperCase().padEnd(5)} ${text}\n`;
    try {
      fs.appendFileSync(logFile(), line, 'utf8');
    } catch {
      /* 文件写不进去时只靠宿主日志，不抛 */
    }
    const sink = ctx.logger?.[lvl] ?? ctx.logger?.info;
    try {
      sink?.(`[xi-${lvl}] ${text}`);
    } catch {
      /* 宿主 logger 不可用就静默 */
    }
  };

  const log = {
    debug: (t) => write('debug', t),
    info: (t) => write('info', t),
    warn: (t) => write('warn', t),
    error: (t) => write('error', t),
  };

  // .env 读到了什么：只说数量，不打印任何值（里面全是 key）
  if (ENV_RESULT.found) {
    log.info(`.env 已读（${ENV_FILE}）：补进 ${ENV_RESULT.loaded.length} 项，已有 ${ENV_RESULT.kept.length} 项不覆盖`);
  } else {
    log.info(`没有 .env（${ENV_FILE}）：只按环境变量 / 插件配置走`);
  }

  // ── 4. 服务：别的 xi-* 插件 inject: ['xiCore'] 就能拿到 ──────────────
  const service = {
    /** 生效配置（只读快照） */
    config: Object.freeze({ ...cfg }),
    /** 统一路径出口，业务代码不许再自己拼 cwd */
    paths: Object.freeze({ ...paths }),
    /** 现在时间（统一出口，方便测试注入） */
    now: () => new Date(),
    /** 橘子 QQ（0 = 没配）：所有「她要主动找谁」的地方都用这一个出口 */
    ownerQq: Number(cfg.ownerQq || 0) || 0,
    /** 会话级时间戳，用于落盘文件名 */
    stamp,
    log,
    /** 干跑开关：批次 1~6 期间必须为 true */
    dryRun: cfg.dryRun !== false,
  };

  let disposeService = null;
  try {
    disposeService = ctx.provide('xiCore', service);
  } catch (error) {
    log.error(`provide('xiCore') 失败：${String(error)}`);
  }

  // ── 5. 模型限速（C9）：挂在宿主 `llm/stream` 瀑布上，所有插件共用同一个闸 ──
  const limiter = createRateLimiter({
    rpm: Number(cfg.llmRpm ?? 60),
    tpm: Number(cfg.llmTpm ?? 1_000_000),
    maxWaitMs: Number(cfg.llmMaxWaitMs ?? 20_000),
    reserveRatio: Number(cfg.llmReserveRatio ?? 0.1),
    logger: log,
  });
  if (cfg.llmRateEnabled !== false) {
    const guard = createStreamGuard({ limiter, logger: log });
    try {
      ctx.on?.('llm/stream', guard);
      log.info(
        `模型限速已就位（硬上限 ${limiter.limits.rpmCeiling} RPM / ${limiter.limits.tpmCeiling} TPM，` +
          `按 ${limiter.limits.rpm} RPM / ${limiter.limits.tpm} TPM 执行、留 ${Math.round(limiter.limits.reserve * 100)}% 余量）`,
      );
    } catch (error) {
      log.warn(`模型限速没装上（宿主没有 llm/stream 瀑布？）：${String(error)}`);
    }
  } else {
    log.info('模型限速未启用（llmRateEnabled=false）');
  }
  service.rate = {
    snapshot: () => limiter.snapshot(),
    reset: () => limiter.reset(),
    limits: limiter.limits,
  };

  // ── 6. 显存槽（U1）：生图与视频理解共用一个，别两边一起抢卡 ──
  const gpuLock = createGpuLock({ logger: log });
  try {
    ctx.provide?.('xiGpuLock', gpuLock);
    log.info('显存槽已就位（生图 / 视频理解共用，一次只放一个）');
  } catch (error) {
    log.warn(`显存槽没注册上：${String(error)}`);
  }

  // ── 退出钩子 ────────────────────────────────────────────────────────
  ctx.on?.('dispose', () => {
    log.info('xi-core 正在卸载');
    try {
      if (typeof disposeService === 'function') disposeService();
    } catch {
      /* 忽略 */
    }
  });

  // ── 启动留痕（批次 1 的验收就靠这行） ───────────────────────────────
  log.info(`xi-core 已加载 node=${process.version} pid=${process.pid} cwd=${process.cwd()}`);
  log.info(`repoRoot=${paths.repoRoot}`);
  log.info(`dataRoot=${paths.dataRoot}`);
  log.info(`dryRun=${service.dryRun} logLevel=${cfg.logLevel} 已建目录=${ensured.length}`);
}
