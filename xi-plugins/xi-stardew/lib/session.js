// @ts-check
/**
 * 星露谷会话——等价搬自旧栈 `src/stardew/session.ts`
 *
 * 起游戏 / 等桥就绪 / 自动读档开房间 / 退出。
 * 星露谷是**文件桥**：有 `state.json` = 游戏起来了；`inGame: true` = 已经读档进农场。
 */
import { spawn } from 'node:child_process';

import { noteStardewJoin, noteStardewLeave } from './experience.js';

export class StvSession {
  /**
   * @param {{bridge:any, gameExe:string, gameDir:string, saveName?:string, logger:any, spawnFn?:Function, noteExperience?:(entry:any)=>void}} options
   */
  constructor(options) {
    this.options = options;
    this.bridge = options.bridge;
    this.logger = options.logger;
    /** 经历层的落笔口：没接上就是 undefined，那就什么都不记 */
    this.noteExperience = options.noteExperience;
    /** @type {any} */
    this.child = null;
    this.joined = false;
  }

  /** 游戏进程还活着吗 */
  get running() {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  /** 已经读档进农场了吗（以 `state.json` 的 `inGame` 为准） */
  get inGame() {
    return this.joined;
  }

  /** 起游戏进程，等桥目录出现状态文件（不负责读档） */
  async join() {
    if (this.running) {
      return this.inGame ? '已经进游戏了。' : '游戏已经在起了（还在标题）。';
    }

    // 先看桥里有没有活的状态：有就别再开第二个，否则两个实例抢同一个桥目录
    const leftover = await this.findRunningGame();
    if (leftover) return leftover;

    const spawnFn = this.options.spawnFn ?? spawn;
    /*
     * 必须注入 `STV_BRIDGE_DIR`（绝对路径）：mod 侧只认这个环境变量——
     * 有它 = 「这个游戏进程是机器人拉起来的」，才写状态、接命令。
     * 必须是绝对路径：mod 侧以游戏目录为 cwd，相对路径对不上。
     */
    const env = { ...process.env, STV_BRIDGE_DIR: this.bridge.dirPath };
    this.child = spawnFn(this.options.gameExe, [], {
      cwd: this.options.gameDir,
      windowsHide: false,
      env,
    });
    this.child.on?.('exit', () => {
      this.logger?.info?.('星露谷游戏进程退出了');
      this.joined = false;
    });

    const sawState = await this.waitFor(30_000, async () => (await this.bridge.read()) !== null);
    if (!sawState) {
      return '游戏进程起来了，但桥目录一直没状态文件（mod 可能没加载，或者启动卡住）。';
    }

    const saveName = String(this.options.saveName ?? '').trim();
    if (!saveName) {
      return '游戏起来了，在标题界面（读档进农场后我再开始看）。';
    }

    // 自动读档 + 开房间（`host` 命令在标题界面执行）
    const host = await this.bridge.run({ cmd: 'host', save: saveName }, 30_000);
    if (!host.ok) {
      return `游戏起来了，但自动读档没成：${host.detail}`;
    }

    // 读档是异步的（SaveGame.Load 走协程），等 `inGame: true`
    const inGame = await this.waitFor(90_000, async () => (await this.bridge.read())?.inGame === true);
    if (inGame) {
      this.markInGame();
      // 真进农场了才算「我开始玩了」；卡在加载里不记
      try {
        noteStardewJoin(this.noteExperience, saveName, await this.bridge.read());
      } catch {
        /* 记经历失败不影响玩 */
      }
      return `读档进「${saveName}」了，房间也开好了，开始玩。`;
    }
    return `读档命令已发出（${host.detail}），但 90 秒还没进农场，可能卡在加载。`;
  }

  /** 记录「已经读档进农场了」 */
  markInGame() {
    this.joined = true;
  }

  /** 退出：先尽量让游戏侧存档，再杀进程 */
  async stop() {
    const wasOpen = (this.child !== null && !this.child.killed) || this.joined;
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
    this.child = null;
    this.joined = false;
    // 真关掉了才记「我不玩了」；本来就没开的时候别凭空留一条
    if (wasOpen) {
      try {
        noteStardewLeave(this.noteExperience);
      } catch {
        /* 记经历失败不影响退出 */
      }
    }
  }

  /** 桥里有没有「还在跑的游戏」（上一个机器人进程留下的） */
  async findRunningGame() {
    const state = await this.bridge.read().catch(() => null);
    if (!state || !state.at) return null;

    const ageMs = Date.now() - state.at;
    if (!Number.isFinite(ageMs) || ageMs > 5 * 60_000) return null;

    const where = state.player ? `，人在${state.player.location}(${state.player.tileX},${state.player.tileY})` : '';
    const pid = state.pid ? `pid ${state.pid}` : '不知道 pid（老 mod）';
    return (
      `已经有一个游戏在跑了（${pid}，${Math.max(0, Math.round(ageMs / 1000))} 秒前还写过状态${where}），` +
      '不重复启动：再开一个会有两个实例抢同一个桥目录，位置和时间会跳。要重开就先把那个窗口关掉。'
    );
  }

  /** 轮询等待一个条件成立（不抛，超时返回 false） */
  async waitFor(timeoutMs, check) {
    const deadline = Date.now() + Number(timeoutMs);
    while (Date.now() < deadline) {
      if (await check()) return true;
      await new Promise((done) => setTimeout(done, 500));
    }
    return false;
  }
}