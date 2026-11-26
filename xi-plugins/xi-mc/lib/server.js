// @ts-check
/**
 * 我的世界：服务端管理（执行层）——等价搬自旧栈 `src/minecraft/server-manager.ts`
 *
 * 决定权在她（想开 / 切 / 重置世界），执行在这里：
 *   停服（RCON stop，优雅不丢档）→ 改 level-name → 起服 → 等她重连。
 * 只连 127.0.0.1，不碰外部服务器。
 */
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { RconClient } from './rcon.js';

/** @param {() => Promise<boolean>} predicate @param {number} timeoutMs @param {number} [intervalMs] */
async function waitFor(predicate, timeoutMs, intervalMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
  throw new Error(`等了 ${Math.round(timeoutMs / 1_000)} 秒还没好`);
}

export class McServerManager {
  /**
   * @param {{serverDir:string, javaPath:string, rconPort:number, rconPassword:string,
   *   ownerPlayer:string, logger:any, spawnFn?:Function, settleMs?:number}} options
   */
  constructor(options) {
    this.options = options;
    this.spawnFn = options.spawnFn ?? spawn;
    this.settleMs = Math.max(0, Number(options.settleMs ?? 5_000));
  }

  async command(cmd) {
    if (!this.options.rconPassword) throw new Error('没配 RCON 密码（MC_RCON_PASSWORD），改不了世界');
    const client = new RconClient();
    try {
      await client.connect('127.0.0.1', this.options.rconPort, this.options.rconPassword);
      return await client.command(cmd);
    } finally {
      client.close();
    }
  }

  async isUp() {
    const client = new RconClient();
    try {
      await client.connect('127.0.0.1', this.options.rconPort, this.options.rconPassword);
      return true;
    } catch {
      return false;
    } finally {
      client.close();
    }
  }

  /** 优雅停服（RCON stop），并等它真的退出 */
  async stopServer() {
    if (!(await this.isUp())) return; // 本来就没跑
    try {
      await this.command('stop');
    } catch {
      // stop 命令发出后连接会立刻断，可能报错，忽略
    }
    await waitFor(async () => !(await this.isUp()), 40_000);
    // RCON 断开 ≠ 进程已退出：服务端还要几秒把世界存档写盘，稍等再走
    await new Promise((resolvePromise) => setTimeout(resolvePromise, this.settleMs));
    this.options.logger?.info?.('[MC] 服务端已优雅关闭');
  }

  async startServer() {
    const out = openSync(join(this.options.serverDir, 'console.log'), 'a');
    const err = openSync(join(this.options.serverDir, 'console-err.log'), 'a');

    /*
     * 20261107：spawn 失败必须有人接着。
     * `java` 不在 PATH、或 `MC_SERVER_JAVA` 写错路径时，子进程会发一个 `error` 事件；
     * **没有监听器 = 未捕获异常**，宿主会直接报错崩掉——橘子看到的「他自己开服务器的时候
     * dsh 出错了」就是这一下（这台机器 PATH 里没有 java）。所以：挂 error 监听、立刻把原因抛出来，
     * 并且不再傻等 90 秒。
     */
    /** @type {Error | null} */
    let spawnError = null;
    const child = this.spawnFn(this.options.javaPath, ['-Xms1G', '-Xmx2G', '-jar', 'server.jar', 'nogui'], {
      cwd: resolve(this.options.serverDir),
      detached: true,
      stdio: ['ignore', out, err],
    });
    child?.on?.('error', (error) => {
      spawnError = error instanceof Error ? error : new Error(String(error));
      this.options.logger?.warn?.(`[MC] 起服务端失败（javaPath=${this.options.javaPath}）：${spawnError.message}`);
    });
    child?.unref?.();

    try {
      // 等 RCON 可连 = 服务端完成启动（比读日志可靠，不受旧日志影响）
      await waitFor(async () => {
        if (spawnError) throw spawnError; // 起不来就别等了，把原因带出去
        return this.isUp();
      }, 90_000);
    } catch (error) {
      const detail = spawnError ? spawnError.message : error instanceof Error ? error.message : String(error);
      throw new Error(
        `服务端没起来：${detail}（用的是 javaPath=${this.options.javaPath}；这台机器 PATH 里可能没有 java，配 MC_SERVER_JAVA 指到 java.exe 的绝对路径）`,
      );
    }
    this.options.logger?.info?.('[MC] 服务端已启动');
  }

  async setLevelName(name) {
    const file = join(this.options.serverDir, 'server.properties');
    const text = await readFile(file, 'utf8');
    const next = text.replace(/^level-name=.*$/m, `level-name=${name}`);
    await writeFile(file, next, 'utf8');
  }

  /** 写 server.properties 的 gamemode；直接改文件才能持久化 */
  async setGameMode(mode) {
    const file = join(this.options.serverDir, 'server.properties');
    const text = await readFile(file, 'utf8');
    const next = text.replace(/^gamemode=.*$/m, `gamemode=${mode}`);
    await writeFile(file, next, 'utf8');
  }

  /** 开新世界 / 切世界是同一件事：改 level-name + gamemode 起服 */
  async applyWorld(name, mode = 'survival') {
    await this.stopServer();
    await this.setLevelName(name);
    await this.setGameMode(mode);
    await this.startServer();
  }

  /** 开一个新世界（旧世界目录保留，没删） */
  async createWorld(name, mode = 'survival') {
    const safe = String(name).replace(/[^\w.-]+/g, '_') || 'world';
    await this.applyWorld(safe, mode);
    if (mode === 'creative' && this.options.ownerPlayer) {
      // 给他开 OP：不然在游戏里敲不了 /gamemode、/give、/tp
      try {
        await this.command(`op ${this.options.ownerPlayer}`);
      } catch (error) {
        this.options.logger?.warn?.(
          `[MC] 给 ${this.options.ownerPlayer} 开 OP 失败：${error instanceof Error ? error.message : String(error)}（可稍后手动在控制台 op）`,
        );
      }
    }
    const modeLabel = mode === 'creative' ? '创造' : '生存';
    return `开了新世界「${safe}」（${modeLabel}模式，旧世界没删，还在原目录里）`;
  }

  /** 切到某个已存在的世界（默认按生存世界处理，别让上次 creative 污染新玩家） */
  async switchWorld(name) {
    await this.applyWorld(String(name), 'survival');
    return `切到「${name}」了`;
  }

  /** 重置：备份旧档 → 同名重新生成 */
  async resetWorld(name) {
    await this.stopServer();
    const worldDir = join(resolve(this.options.serverDir), String(name));
    const backup = `${worldDir}.bak-${Date.now()}`;
    try {
      await rename(worldDir, backup);
    } catch {
      // 目录不存在也继续
    }
    await this.setLevelName(String(name));
    await this.setGameMode('survival');
    await this.startServer();
    return `「${name}」已重开，旧档备份在 ${backup}`;
  }
}