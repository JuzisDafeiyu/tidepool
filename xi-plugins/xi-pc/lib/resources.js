// @ts-check
/**
 * 系统资源自省（`pc_resources`）——等价搬自旧栈 `src/pc/resources.ts`
 *
 * 她得知道自己脚下这台机器累不累：内存快满了、显存被 ComfyUI 吃光了，
 * 再开一个重活就会 OOM。这个工具**只读**，不动任何东西、不审批。
 *
 * 三块数据，按可靠性排：
 *   - 内存 / CPU 核数：`node:os`，跨平台、零依赖；
 *   - CPU 占用：两次采样 `os.cpus()` 算差值；
 *   - 显存：只有装了 NVIDIA 才有 `nvidia-smi`；没有就说没有，不猜。
 */
import { execFile } from 'node:child_process';
import { cpus, freemem, totalmem } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 采两次算占用率（0~100）；间隔太短噪声大，200ms 够用 */
async function cpuUsage() {
  const read = () => {
    let idle = 0;
    let total = 0;
    for (const cpu of cpus()) {
      for (const value of Object.values(cpu.times)) total += value;
      idle += cpu.times.idle;
    }
    return { idle, total };
  };

  const before = read();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = read();

  const totalDiff = after.total - before.total;
  const idleDiff = after.idle - before.idle;
  if (totalDiff <= 0) return 0;
  return Math.max(0, Math.min(100, ((totalDiff - idleDiff) / totalDiff) * 100));
}

/** @param {number} bytes */
function gb(bytes) {
  return `${(bytes / 1024 ** 3).toFixed(1)}G`;
}

/**
 * 查 NVIDIA 显存：没装驱动 / 没显卡 / 命令超时都返回 null——**环境没有不等于报错**。
 * @param {any} logger
 * @returns {Promise<{name:string, usedMb:number, totalMb:number}|null>}
 */
export async function readGpu(logger) {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.used,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 3_000, windowsHide: true },
    );
    const first = stdout.trim().split('\n')[0];
    if (!first) return null;

    const [name, used, total] = first.split(',').map((item) => item.trim());
    const usedMb = Number(used);
    const totalMb = Number(total);
    if (!Number.isFinite(usedMb) || !Number.isFinite(totalMb)) return null;
    return { name: name ?? 'NVIDIA', usedMb, totalMb };
  } catch (error) {
    logger?.debug?.(`nvidia-smi 不可用：${String(error)}`);
    return null;
  }
}

/**
 * @param {any} logger
 * @returns {Promise<{memUsed:number, memTotal:number, cpuPercent:number, cpuCores:number, gpu:any}>}
 */
export async function readResources(logger) {
  const total = totalmem();
  const free = freemem();
  const [usage, gpu] = await Promise.all([cpuUsage(), readGpu(logger)]);

  return {
    memUsed: Math.max(0, total - free),
    memTotal: total,
    cpuPercent: usage,
    cpuCores: cpus().length,
    gpu,
  };
}

/**
 * 说成人话：她读得懂、也能据此决定「要不要再开重活」
 * @param {any} snapshot
 */
export function renderResources(snapshot) {
  const memPercent = snapshot.memTotal > 0 ? (snapshot.memUsed / snapshot.memTotal) * 100 : 0;
  const lines = [
    `内存：已用 ${gb(snapshot.memUsed)} / ${gb(snapshot.memTotal)}（${memPercent.toFixed(0)}%）`,
    `CPU：${snapshot.cpuCores} 个逻辑核心，当前占用 ${snapshot.cpuPercent.toFixed(0)}%`,
  ];

  if (snapshot.gpu) {
    const percent = snapshot.gpu.totalMb > 0 ? (snapshot.gpu.usedMb / snapshot.gpu.totalMb) * 100 : 0;
    lines.push(
      `显存：已用 ${(snapshot.gpu.usedMb / 1024).toFixed(1)}G / ${(snapshot.gpu.totalMb / 1024).toFixed(1)}G（${percent.toFixed(0)}%）· ${snapshot.gpu.name}`,
    );
  } else {
    lines.push('显存：这台机器上没有可查的 NVIDIA 显卡（不是出错，是没这东西）');
  }

  const heavy =
    memPercent > 85 ||
    snapshot.cpuPercent > 85 ||
    (snapshot.gpu ? snapshot.gpu.usedMb / snapshot.gpu.totalMb > 0.9 : false);
  lines.push(
    heavy
      ? '（现在挺吃紧的：再开生图 / 视频这类重活容易卡死或崩，可以先等等。）'
      : '（还好，开个重活不至于撑不住。）',
  );

  return lines.join('\n');
}