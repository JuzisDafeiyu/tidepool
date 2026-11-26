// @ts-check
/**
 * ADB 命令封装（照旧栈 `src/phone/adb.ts` 等价搬迁）。
 *
 * 直接 spawn adb 可执行文件，参数以数组传递（不经过 shell），
 * 任务文本不会被当成命令执行；每次调用都有超时，避免卡死。
 */
import { spawn } from 'node:child_process';
import { SerialQueue } from './util.js';

/**
 * @typedef {object} AdbOptions
 * @property {string} adbPath 可执行文件路径，找不到时回退到 PATH 里的 adb
 * @property {string} serial 目标设备序列号；空字符串表示不指定
 * @property {number} timeoutMs 单条命令超时
 * @property {{debug:(m:string)=>void,warn:(m:string)=>void,info:(m:string)=>void,error?:(m:string)=>void}} logger
 *
 * @typedef {object} AdbResult
 * @property {string} stdout
 * @property {string} stderr
 * @property {number} code
 */

export class Adb {
  /** @param {AdbOptions} options */
  constructor(options) {
    this.options = options;
    this.serial = options.serial;
    /** 单飞：同一台设备上的 adb 命令串行 */
    this.queue = new SerialQueue();
  }

  /** 当前目标设备 */
  get target() {
    return this.serial;
  }

  /** @param {string} serial */
  useSerial(serial) {
    this.serial = serial;
  }

  /**
   * 执行 adb 子命令，返回文本输出
   * @param {string[]} args
   * @returns {Promise<AdbResult>}
   */
  async exec(args) {
    const output = await this.spawnAdb(args);
    return { stdout: output.stdout.toString('utf8'), stderr: output.stderr, code: output.code };
  }

  /**
   * 执行 adb 子命令，返回原始字节（截图用）
   * @param {string[]} args
   * @returns {Promise<Buffer>}
   */
  async execOut(args) {
    return (await this.spawnAdb(args)).stdout;
  }

  /**
   * 执行 adb shell 命令，自动去掉首尾空白
   * @param {string} command
   * @returns {Promise<string>}
   */
  async shell(command) {
    const output = await this.spawnAdb(['shell', command]);
    return output.stdout.toString('utf8').trim();
  }

  /**
   * 执行 adb shell 命令，忽略退出码
   * uiautomator dump 在部分系统上会 segfault（退出码 139），但文件其实已经写好了。
   * @param {string} command
   * @param {number} [timeoutMs]
   * @returns {Promise<string>}
   */
  async shellUnchecked(command, timeoutMs) {
    const output = await this.spawnAdb(['shell', command], true, timeoutMs);
    return output.stdout.toString('utf8').trim();
  }

  /** adb 是否可用 */
  async version() {
    const output = await this.spawnAdb(['version']);
    return output.stdout.toString('utf8').split('\n')[0]?.trim() ?? '';
  }

  /** 已连接的设备列表 */
  async devices() {
    const text = (await this.spawnAdb(['devices'])).stdout.toString('utf8');
    return text
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line.endsWith('\tdevice') || /\sdevice$/.test(line))
      .map((line) => line.split(/\s+/)[0] ?? '')
      .filter(Boolean);
  }

  /**
   * 连接网络设备（模拟器），失败不抛异常而是返回 false
   * @param {string} address
   * @returns {Promise<boolean>}
   */
  async connect(address) {
    try {
      const text = (await this.spawnAdb(['connect', address])).stdout.toString('utf8');
      this.options.logger.debug(`adb connect ${address} → ${text.trim()}`);
      return /connected|already connected/i.test(text);
    } catch (error) {
      this.options.logger.warn(
        `adb connect ${address} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /** @param {string} address */
  async disconnect(address) {
    try {
      await this.spawnAdb(['disconnect', address]);
    } catch {
      // 断开失败无所谓
    }
  }

  /**
   * @param {string[]} args
   * @param {boolean} [ignoreExitCode]
   * @param {number} [timeoutMs]
   * @returns {Promise<{stdout: Buffer, stderr: string, code: number}>}
   */
  spawnAdb(args, ignoreExitCode = false, timeoutMs) {
    const label = args[0] ?? 'adb';
    return /** @type {Promise<{stdout: Buffer, stderr: string, code: number}>} */ (
      this.queue.run(label, () => this.spawnAdbRaw(args, ignoreExitCode, timeoutMs))
    );
  }

  /**
   * @param {string[]} args
   * @param {boolean} ignoreExitCode
   * @param {number | undefined} timeoutMs
   * @returns {Promise<{stdout: Buffer, stderr: string, code: number}>}
   */
  spawnAdbRaw(args, ignoreExitCode, timeoutMs) {
    const fullArgs = this.serial ? ['-s', this.serial, ...args] : args;
    const limit = timeoutMs ?? this.options.timeoutMs;

    return new Promise((resolve, reject) => {
      const child = spawn(this.options.adbPath, fullArgs, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      /** @type {Buffer[]} */
      const chunks = [];
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        reject(new Error(`adb ${args[0] ?? ''} 超时（${limit}ms）`));
      }, limit);

      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(
            /ENOENT/.test(error.message)
              ? `找不到 adb：${this.options.adbPath}（请检查 ADB_PATH）`
              : error.message,
          ),
        );
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        const output = Buffer.concat(chunks);
        const exitCode = code ?? 0;
        if (exitCode === 0 || ignoreExitCode) {
          resolve({ stdout: output, stderr, code: exitCode });
          return;
        }

        const reason = stderr.trim() || output.toString('utf8').trim();
        reject(
          new Error(`adb ${args.join(' ')} 退出码 ${String(exitCode)}：${reason.slice(0, 200)}`),
        );
      });
    });
  }
}