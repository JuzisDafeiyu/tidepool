// @ts-check
/**
 * 本地 ComfyUI 服务的进程管理（等价搬自旧栈 `src/image/comfy-server.ts`）
 *
 * 与 VLM 服务同款思路，但方向相反：
 *   - **不随机器人一起启动**，只在要生图时由编排器拉起；
 *   - 已经在跑就复用（探活 `/system_stats`），不重复启动，也不去管别人起的进程；
 *   - 起不来**只告警**（生图那边会如实回「ComfyUI 没启动」），绝不让机器人启动失败；
 *   - 自己起的进程在退出时自己收掉。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** 从地址里取端口；解析不出来就用 8188 */
export function safePort(baseUrl) {
  try {
    const url = new URL(String(baseUrl));
    return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  } catch {
    return 8188;
  }
}

function sleep(/** @type {number} */ ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 探活：3 秒内 /system_stats 回 200 算活着 */
async function ping(baseUrl) {
  try {
    const response = await fetch(`${baseUrl}/system_stats`, { signal: AbortSignal.timeout(3_000) });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * 彻底结束进程（连带子进程）
 *
 * Windows 上用 `taskkill /T /F` 杀整棵进程树；其它平台退化为 kill。
 * ComfyUI 某些自定义节点会再拉子进程，只 kill 主进程会留孤儿占显存。
 */
function killTree(child) {
  const pid = child.pid;
  if (!pid) {
    child.kill();
    return;
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill());
    killer.on('exit', () => {
      if (child.exitCode === null) child.kill();
    });
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      child.kill();
    }
  }
}

/**
 * 确保 ComfyUI 在跑
 *
 * @param {{baseUrl:string, autoStart?:boolean, pythonPath?:string, workdir?:string, startTimeoutMs?:number}} config
 * @param {any} logger
 * @returns {Promise<{stop:()=>void}|null>} 只有「这次启动的」才返回句柄；复用已有服务返回 null
 */
export async function ensureComfyServer(config, logger) {
  const log = logger ?? { info: () => {}, warn: () => {}, debug: () => {} };

  if (await ping(config.baseUrl)) {
    log.info?.(`ComfyUI 已在运行：${config.baseUrl}（复用，不重复启动）`);
    return null;
  }

  if (config.autoStart !== true) {
    log.info?.('ComfyUI 未运行，且 COMFYUI_AUTOSTART=false：生图前需先手动启动');
    return null;
  }

  const python = String(config.pythonPath ?? '').trim();
  if (!python || !existsSync(python)) {
    log.warn?.(`找不到启动 ComfyUI 的 Python：${python || '（未配置）'}，设置 COMFYUI_PYTHON`);
    return null;
  }

  const workdir = String(config.workdir ?? '').trim();
  const mainPy = join(workdir, 'main.py');
  if (!workdir || !existsSync(mainPy)) {
    log.warn?.(`找不到 ComfyUI 入口：${mainPy}，设置 COMFYUI_DIR`);
    return null;
  }

  const port = safePort(config.baseUrl);
  log.info?.(`启动本地 ComfyUI：${python} ${mainPy} --listen 127.0.0.1 --port ${port}`);

  let lastError = '';
  const child = spawn(python, [mainPy, '--listen', '127.0.0.1', '--port', String(port)], {
    cwd: workdir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // 子进程日志统一 UTF-8，否则中文在父进程里是乱码
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
  });

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (/** @type {string} */ chunk) => {
    const line = chunk.trim();
    if (line) log.debug?.(`[comfy] ${line.slice(0, 200)}`);
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (/** @type {string} */ chunk) => {
    const line = chunk.trim().split(/\r?\n/).filter(Boolean).pop();
    if (line) lastError = line.slice(0, 300);
  });

  let exited = false;
  child.on('exit', (code) => {
    exited = true;
    if (code !== 0 && code !== null) log.warn?.(`ComfyUI 退出（code ${code}）：${lastError}`);
  });
  child.on('error', (error) => {
    exited = true;
    lastError = error.message;
    log.warn?.(`ComfyUI 启动失败：${error.message}`);
  });

  /** @type {{stop:()=>void}} */
  const handle = {
    stop() {
      if (!exited) killTree(child);
    },
  };

  const timeout = Number(config.startTimeoutMs) > 0 ? Number(config.startTimeoutMs) : 60_000;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (exited) {
      log.warn?.(`ComfyUI 没起来：${lastError || '进程已退出'}`);
      return handle;
    }
    if (await ping(config.baseUrl)) {
      log.info?.(`ComfyUI 已就绪：${config.baseUrl}`);
      return handle;
    }
    await sleep(1_000);
  }

  log.warn?.(`等了 ${Math.round(timeout / 1000)} 秒 ComfyUI 仍没就绪：${lastError || '无输出'}`);
  return handle;
}