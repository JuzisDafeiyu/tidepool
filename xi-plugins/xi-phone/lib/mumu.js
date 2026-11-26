// @ts-check
/**
 * MuMu 模拟器控制（照旧栈 `src/phone/mumu.ts` 等价搬迁）。
 *
 * 通过 MuMuManager.exe：
 *   1. 查询实例状态（没启动就拉起）
 *   2. 拿到该实例的 adb 端口（不同版本端口不一样，不写死）
 *   3. 兜底按配置端口连接
 *
 * 注意：旧栈用 `process.cwd()` 找同目录下的 MuMuPlayer；宿主 cwd 是 profile 目录，
 * 这里改成「repoRoot 及其父目录」由调用方传入（找不到就走常见安装路径）。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** MuMuManager 常见安装位置（Windows） */
const MANAGER_CANDIDATES = [
  'D:/MuMuPlayer/nx_main/MuMuManager.exe',
  'C:/Program Files/Netease/MuMuPlayer-12.0/nx_main/MuMuManager.exe',
  'C:/Program Files/Netease/MuMuPlayerGlobal-12.0/nx_main/MuMuManager.exe',
  'C:/Program Files/Netease/MuMuPlayer-9.0/nx_main/MuMuManager.exe',
  'C:/Program Files/Netease/MuMuPlayer/nx_main/MuMuManager.exe',
];

/**
 * @typedef {object} MuMuOptions
 * @property {string} managerPath MuMuManager.exe 路径，空字符串表示自动探测
 * @property {number} index 多开实例序号，0 表示主实例
 * @property {number} fallbackPort 兜底端口（MuMu 12 默认 16384）
 * @property {number} timeoutMs
 * @property {{debug:(m:string)=>void,warn:(m:string)=>void,info:(m:string)=>void}} logger
 * @property {string} [repoRoot] 仓库根（用于「同目录 / 上一级」探测）
 */

export class MuMu {
  /** @param {MuMuOptions} options */
  constructor(options) {
    this.options = options;
    /** @type {string | null | undefined} */
    this.manager = undefined;
  }

  /** MuMuManager.exe 的实际路径，找不到时为 null */
  get managerPath() {
    if (this.manager !== undefined) return this.manager;

    const configured = this.options.managerPath.trim();
    if (configured) {
      this.manager = existsSync(configured) ? configured : null;
      if (!this.manager) this.options.logger.warn(`MUMU_MANAGER_PATH 指向的文件不存在：${configured}`);
      return this.manager;
    }

    const root = this.options.repoRoot ?? '';
    const extra = root
      ? [
          join(root, 'MuMuPlayer', 'nx_main', 'MuMuManager.exe'),
          join(root, '..', 'MuMuPlayer', 'nx_main', 'MuMuManager.exe'),
        ]
      : [];
    this.manager = [...extra, ...MANAGER_CANDIDATES].find((path) => existsSync(path)) ?? null;

    if (this.manager) this.options.logger.debug(`MuMuManager：${this.manager}`);
    return this.manager;
  }

  /**
   * 查询实例 adb 地址
   * @returns {Promise<string | null>}
   */
  async adbAddress() {
    const manager = this.managerPath;
    if (!manager) return null;

    try {
      const { stdout } = await this.runRaw(manager, ['adb', '-v', String(this.options.index)]);
      const parsed = parseAdbAddress(stdout);
      if (parsed) return parsed;
      const errcode = readErrcode(stdout);
      this.options.logger.debug(
        `MuMu adb 暂不可用${errcode ? `（errcode ${errcode}）` : ''}，改从 info 取端口`,
      );
    } catch (error) {
      this.options.logger.debug(
        `查询 MuMu adb 端口失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    try {
      const { stdout } = await this.runRaw(manager, ['info', '-v', String(this.options.index)]);
      const parsed = parseAdbAddress(stdout);
      if (parsed) return parsed;
    } catch {
      // info 也拿不到就继续兜底
    }

    return `127.0.0.1:${this.options.fallbackPort}`;
  }

  /** 实例是否正在运行 */
  async isRunning() {
    const manager = this.managerPath;
    if (!manager) return false;

    try {
      const { stdout } = await this.runRaw(manager, ['info', '-v', String(this.options.index)]);
      return (
        /"player_state"\s*:\s*"(running|start_finished)"/i.test(stdout) ||
        /"is_android_started"\s*:\s*true/i.test(stdout)
      );
    } catch {
      return false;
    }
  }

  /** 启动实例（已在运行则忽略） */
  async launch() {
    const manager = this.managerPath;
    if (!manager) {
      this.options.logger.warn('未找到 MuMuManager.exe，跳过自动启动（请手动打开模拟器）');
      return false;
    }

    if (await this.isRunning()) {
      this.options.logger.debug('MuMu 实例已在运行');
      return true;
    }

    try {
      this.options.logger.info(`正在启动 MuMu 实例 ${this.options.index}...`);
      await this.run(manager, ['control', '-v', String(this.options.index), 'launch'], 30_000);
      return true;
    } catch (error) {
      this.options.logger.warn(
        `启动 MuMu 失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /** 关闭实例 */
  async shutdown() {
    const manager = this.managerPath;
    if (!manager) return;
    try {
      await this.run(manager, ['control', '-v', String(this.options.index), 'shutdown'], 20_000);
    } catch (error) {
      this.options.logger.warn(
        `关闭 MuMu 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * @param {string} bin
   * @param {string[]} args
   * @param {number} [timeoutMs]
   * @returns {Promise<string>}
   */
  async run(bin, args, timeoutMs = this.options.timeoutMs) {
    const { code, stdout, stderr } = await this.runRaw(bin, args, timeoutMs);
    if (code === 0) return stdout;

    const errcode = readErrcode(stdout);
    if (errcode === 0) return stdout;

    const signed = code !== null && code > 2_147_483_647 ? code - 4_294_967_296 : code;
    throw new Error(stderr.trim() || `MuMuManager 退出码 ${String(signed)}`);
  }

  /**
   * 原样返回退出码与输出（查询类命令「有 JSON 但退出码非 0」是常态）
   * @param {string} bin
   * @param {string[]} args
   * @param {number} [timeoutMs]
   * @returns {Promise<{code: number|null, stdout: string, stderr: string}>}
   */
  runRaw(bin, args, timeoutMs = this.options.timeoutMs) {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        reject(new Error(`MuMuManager ${args.join(' ')} 超时（${timeoutMs}ms）`));
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }
}

/**
 * 从 `{"errcode": -202, "errmsg": "..."}` 里取出错误码
 * @param {string} output
 * @returns {number | null}
 */
function readErrcode(output) {
  try {
    const payload = /** @type {{errcode?: number, error_code?: number}} */ (
      JSON.parse(output.trim())
    );
    const code = payload.errcode ?? payload.error_code;
    return typeof code === 'number' ? code : null;
  } catch {
    return null;
  }
}

/**
 * 从 MuMuManager 输出里解析 adb 地址（新版本 JSON / 老版本 `adb connect host:port`）
 * @param {string} output
 * @returns {string | null}
 */
function parseAdbAddress(output) {
  const text = output.trim();

  try {
    const payload = /** @type {{adb_host?: string, adb_port?: number, host_ip?: string, port?: number}} */ (
      JSON.parse(text)
    );
    const host = payload.adb_host ?? payload.host_ip ?? '127.0.0.1';
    const port = payload.adb_port ?? payload.port;
    if (port) return `${host}:${port}`;
  } catch {
    // 不是 JSON，继续按文本解析
  }

  const direct = /(\d{1,3}(?:\.\d{1,3}){3}:\d+)/.exec(text);
  if (direct) return direct[1];

  const port = /"adb_port"\s*:\s*(\d+)/.exec(text);
  if (port) return `127.0.0.1:${port[1]}`;

  return null;
}