// @ts-check
/**
 * 本地嵌入服务的「确保在跑」—— 照旧栈 `src/memory/embed-service.ts` 等价搬迁。
 *
 * 背景：语义召回要 `127.0.0.1:11435`（`scripts/embed/server.py`，Ollama 形态）。
 * 服务没起时，`MEMORY_EMBED_AUTOSTART=true` 就把它拉起来；起不来只 warn，
 * 检索安静退回关键词，对对话零影响。
 *
 * 三个必须做对的点（旧栈注释原话）：
 *   1. **先探活再拉**：已在跑就复用，绝不再 spawn 一个（双绑会互相抢端口）；
 *   2. **进程内防重入**：并发调用共用同一次拉起（模型加载慢于探活窗口时最容易踩）；
 *   3. **不阻塞启动**：调用方 fire-and-forget，最多后台等 waitMs。
 */
import { stat, open, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

/** 进程内防重入：同一时刻只允许一次「拉起嵌入服务」在跑 */
/** @type {Promise<EnsureResult> | null} */
let ensureInFlight = null;

/**
 * @typedef {{action:'already-up'|'started'|'started-slow'|'skipped'|'failed', detail?:string}} EnsureResult
 */

/**
 * 探活：Ollama 形态的 /api/tags
 * @param {string} baseUrl
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export async function probeEmbedService(baseUrl, timeoutMs = 1_500) {
  try {
    const response = await fetch(`${String(baseUrl).replace(/\/+$/, '')}/api/tags`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * 确保嵌入服务在跑；没在跑就拉起启动脚本。
 *
 * 返回结果只用于日志与自检，调用方**不需要**根据它改行为。
 * @param {{baseUrl:string, repoRoot:string, logger:{info:Function,warn:Function,debug?:Function}, script?:string, waitMs?:number}} options
 * @returns {Promise<EnsureResult>}
 */
export async function ensureEmbedService(options) {
  if (ensureInFlight) return ensureInFlight;
  ensureInFlight = ensureEmbedServiceInner(options).finally(() => {
    ensureInFlight = null;
  });
  return ensureInFlight;
}

/**
 * @param {{baseUrl:string, repoRoot:string, logger:{info:Function,warn:Function,debug?:Function}, script?:string, waitMs?:number}} options
 * @returns {Promise<EnsureResult>}
 */
async function ensureEmbedServiceInner(options) {
  const { logger, repoRoot } = options;
  const baseUrl = String(options.baseUrl ?? '').trim();
  if (!baseUrl) return { action: 'skipped', detail: '没有配置嵌入地址' };

  if (await probeEmbedService(baseUrl)) {
    logger.debug?.(`嵌入服务已在跑：${baseUrl}`);
    return { action: 'already-up' };
  }

  if (process.platform !== 'win32') {
    logger.warn(`嵌入服务没起来，且当前系统不会自动拉起（${process.platform}）：${baseUrl}`);
    return { action: 'skipped', detail: '仅 Windows 自动拉起' };
  }

  const script = resolve(repoRoot, options.script ?? 'scripts/embed/start.cmd');
  try {
    const info = await stat(script);
    if (!info.isFile()) throw new Error('不是文件');
  } catch {
    logger.warn(`嵌入服务没起来，启动脚本也不在：${script}`);
    return { action: 'failed', detail: `找不到 ${script}` };
  }

  // 输出落到文件，免得后台进程的报错没人看得见
  const logPath = join(repoRoot, 'data', 'logs', 'embed.auto.log');
  /** @type {any} */
  let handle = null;
  try {
    // 日志目录不一定存在（新栈的日志落在 data/xi-logs，data/logs 没人建）→ 先补建
    await mkdir(dirname(logPath), { recursive: true });
    handle = await open(logPath, 'a');
    const child = spawn('cmd.exe', ['/c', script], {
      cwd: repoRoot,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', handle.fd, handle.fd],
    });
    child.unref();
    logger.info(`嵌入服务没在跑，已拉起来：${script}（日志 ${logPath}）`);
  } catch (error) {
    logger.warn(
      `嵌入服务拉起失败：${error instanceof Error ? error.message : String(error)}（检索退回关键词）`,
    );
    return { action: 'failed', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    // 子进程继承了 fd，这里关掉自己那份
    await handle?.close().catch(() => undefined);
  }

  const deadline = Date.now() + (options.waitMs ?? 12_000);
  while (Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 700));
    if (await probeEmbedService(baseUrl)) {
      logger.info(`嵌入服务已就绪：${baseUrl}`);
      return { action: 'started' };
    }
  }

  logger.warn(`嵌入服务已拉起但还没就绪（${baseUrl}），前几分钟检索会退回关键词`);
  return { action: 'started-slow' };
}