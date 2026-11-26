// @ts-check
/**
 * 拉起 CosyVoice3 常驻服务（20261107，Y11）。
 *
 * 背景：这套 CosyVoice 跑在 WSL 里（`E:\feiyu-cosy-serve\server.py`）。WSL 会跟着宿主停，
 * 所以 dsh 起来时如果服务不在，就顺手把它拉起来——**让它是宿主自己的子进程**
 * （宿主活着它就在；宿主重启时旧的被收掉、新的再起）。
 *
 * 为什么不是 detached / nohup：实测过，`detached + stdio:ignore` 时 node 一退出，
 * WSL 那边就被切断，服务根本没留下（日志时间戳都不动）。前台挂一个子进程反而稳。
 *
 * 三条约束：
 *   - **不等它就绪**：模型加载约 50 秒，就绪前那句语音会降级成文字；
 *   - **幂等**：服务在就什么也不做（插件热重载会重复调）；
 *   - **不吞错**：拉不起来只 warn，语音链路本来就允许降级。
 */
import { spawn } from 'node:child_process';

/** 留住子进程引用，别让它被 GC 收掉 */
let childRef = null;

/**
 * @param {{url?: string, distro?: string, startCmd?: string, logger?: any, timeoutMs?: number}} [options]
 * @returns {Promise<'already'|'starting'|'no-url'|'no-cmd'|'error'>}
 */
export async function ensureCosyVoiceService(options = {}) {
  const log = options.logger ?? {};
  const url = String(options.url ?? '').trim().replace(/\/+$/, '');
  if (!url) return 'no-url';

  // 先问一句 /health：已经起来了就什么都不做
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(options.timeoutMs) || 1500);
    try {
      const response = await fetch(`${url}/health`, { signal: controller.signal });
      if (response.ok) return 'already';
    } finally {
      clearTimeout(timer);
    }
  } catch {
    /* 没在跑，往下走 */
  }

  const distro = String(options.distro ?? 'Ubuntu-24.04').trim();
  const startCmd = String(options.startCmd ?? '').trim();
  if (!startCmd) return 'no-cmd';

  try {
    const child = spawn('wsl.exe', ['-d', distro, '--', 'bash', '-c', startCmd], {
      stdio: 'ignore',
      windowsHide: true,
    });
    childRef = child;
    child.on('exit', (code) => {
      if (childRef === child) childRef = null;
      log.debug?.(`CosyVoice 服务进程退出（code ${String(code)}）`);
    });
    child.on('error', (error) => {
      log.warn?.(`拉起 CosyVoice 失败：${String(error)}`);
    });
    log.info?.(
      `CosyVoice 服务没起，作为宿主的子进程拉起中（约 50 秒）：${distro} · ${startCmd.split(' ').slice(0, 4).join(' ')}…`,
    );
    return 'starting';
  } catch (error) {
    log.warn?.(`拉起 CosyVoice 失败：${String(error)}`);
    return 'error';
  }
}

/** 停掉自己拉起来的那个（宿主 dispose 时用；不是自己拉的就什么都不做） */
export function stopCosyVoiceService() {
  if (!childRef) return false;
  try {
    childRef.kill();
  } catch {
    /* 已经退出了 */
  }
  childRef = null;
  return true;
}