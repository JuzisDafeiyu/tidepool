// @ts-check
/**
 * 玩杀戮尖塔：身体（小脑）
 *
 * 她是 agent（大脑），这里只负责「身体」：
 *   - 启动 / 停止游戏进程（ModTheSpire + CommunicationMod）
 *   - 读桥进程落下的游戏状态（state.json / state.seq）
 *   - 把命令写进 command.txt，等新状态回来
 *   - 急停文件 STS_STOP
 *
 * 不思考、不写记忆、不调模型；所有决策都在主 agent 那一轮里。
 */
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { noteSpireProgress } from './experience.js';

const execFileAsync = promisify(execFile);

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export class SpireSession {
  /**
   * @param {{cfg:any, logger:any, launcher?:Function, killer?:Function, noteExperience?:(entry:any)=>void}} options
   */
  constructor(options) {
    this.cfg = options.cfg;
    this.logger = options.logger;
    /** 经历层的落笔口：没接上就是 undefined，那就什么都不记 */
    this.noteExperience = options.noteExperience;
    this.launcher =
      options.launcher ??
      ((file, args, opts) =>
        spawn(file, args, {
          cwd: opts?.cwd,
          stdio: 'ignore',
          detached: true,
          windowsHide: false,
        }));
    this.killer = options.killer ?? ((pid) => execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }));
    this.dir = resolve(String(options.cfg.bridgeDir));
    /** @type {number|null} */
    this.gamePid = null;
    this.lastSeq = 0;
    /** 最后一次带 game_state 的好局面（错误帧不许覆盖它；JSDoc 见 state()） */
    /** @type {any} */
    this.lastGood = null;
  }

  get statePath() {
    return resolve(this.dir, 'state.json');
  }
  get seqPath() {
    return resolve(this.dir, 'state.seq');
  }
  get commandPath() {
    return resolve(this.dir, 'command.txt');
  }

  /** 游戏进程还活着（不代表桥活着；桥是否就绪看 state.seq） */
  get running() {
    return this.gamePid !== null;
  }

  /** 急停文件在 = 不许启动 / 正在玩也要立刻停 */
  async stopRequested() {
    try {
      await access(resolve(String(this.cfg.stopFile)));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 读最新状态；没文件返回 null。
   *
   * 20261117 真机（橘子：「先等一下，你先把 bug 改了」）：一条命令被游戏拒掉时，
   * CommunicationMod 会把 state.json 覆盖成 `{"ready_for_command":true,"error":"…"}` ——
   * **没有 game_state**。原来的实现照原样返回，于是之后每一句 `sts_look` 都读到这个错误帧、
   * 把同一句 error 当成工具结果抛出来，看着就像「整个人卡住了 / 掉回主菜单」。
   *
   * 现在：错误帧不覆盖「最后一次好局面」——用 `lastGood` 兜住，
   * 并且把这条错误挂在返回值的 `lastError` 上，让上层能说「刚才那条命令被拒了，局面没变」。
   */
  async state() {
    try {
      const raw = await readFile(this.statePath, 'utf8');
      if (!raw.trim()) return this.lastGood ?? null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (parsed.game_state) {
          this.lastGood = parsed;
          return parsed;
        }
        /*
         * 20261118 重建桥之后发现：主菜单 / 结算这类帧**本来就没有 game_state**
         * （`{available_commands, ready_for_command, in_game:false}`），它们是正常的，
         * 不能当"错误帧"丢掉——否则 `sts_status` 一直回「还没收到状态」，连开局都开不了。
         * 只有带 `error` 的那种才用 lastGood 兜住。
         */
        const error = String(parsed.error ?? '').trim();
        if (!error) return parsed;
        if (this.lastGood) return { ...this.lastGood, lastError: error };
        return { ...parsed, lastError: error };
      }
      return this.lastGood ?? null;
    } catch {
      return this.lastGood ?? null;
    }
  }

  /** 当前状态序号（桥每推一条状态 +1） */
  async seq() {
    try {
      return Number((await readFile(this.seqPath, 'utf8')).trim()) || 0;
    } catch {
      return 0;
    }
  }

  /**
   * 启动游戏（带 CommunicationMod）并等桥就绪
   *
   * 以「state.seq ≥ 1」作为就绪判据，而不是只看进程在不在——
   * 进程活着但桥没起来，等于没有身体。
   */
  async start() {
    if (await this.stopRequested()) {
      throw new Error(`急停文件在（${this.cfg.stopFile}），不启动游戏。`);
    }
    if (this.gamePid !== null) return;

    await mkdir(this.dir, { recursive: true });
    await rm(this.statePath, { force: true }).catch(() => undefined);
    await rm(this.seqPath, { force: true }).catch(() => undefined);
    await rm(this.commandPath, { force: true }).catch(() => undefined);
    this.lastSeq = 0;

    /*
     * `-Dfile.encoding=UTF-8`（20261118）：重建桥之后中文全成了乱码（`ȼ��֮Ѫ`）。
     * 旧桥估计自己做过转码，新桥按 UTF-8 读 stdin，而 JVM 默认输出平台编码（GBK）——
     * 让 JVM 统一输出 UTF-8，桥这一侧就不用装 iconv。
     */
    const args = ['-Dfile.encoding=UTF-8', '-jar', 'ModTheSpire.jar', '--mods', String(this.cfg.mods), '--skip-launcher'];
    this.logger?.info?.(`[STS] 启动游戏：${this.cfg.javaPath} ${args.join(' ')}`);
    /** @type {any} */
    let child;
    try {
      child = await this.launcher(this.cfg.javaPath, args, { cwd: this.cfg.gameDir, detached: true });
    } catch (error) {
      throw new Error(`游戏进程没起来：${error instanceof Error ? error.message : String(error)}`);
    }
    child?.unref?.();
    this.gamePid = Number(child?.pid ?? 0) || null;
    if (this.gamePid === null) throw new Error('游戏进程没起来（拿不到 pid）');

    const deadline = Date.now() + Number(this.cfg.startTimeoutMs);
    while (Date.now() < deadline) {
      if (await this.stopRequested()) {
        await this.stop();
        throw new Error('急停文件出现，已停止游戏。');
      }
      if ((await this.seq()) >= 1) {
        this.lastSeq = await this.seq();
        this.logger?.info?.(`[STS] 桥已就绪（seq=${this.lastSeq}）`);
        return;
      }
      await sleep(500);
    }

    await this.stop();
    throw new Error(
      `等了 ${Math.round(Number(this.cfg.startTimeoutMs) / 1000)} 秒桥还没起来。检查两处：\n` +
        '  1) CommunicationMod 的 config.properties 里 command 是否指向桥进程；\n' +
        '  2) ModTheSpire 的 mod_lists.json 是否是「jar 文件名数组」——为空会弹 mod 选择器，游戏进不去。',
    );
  }

  /**
   * 下发一条命令，等新状态
   *
   * CommunicationMod 是同步问答：桥收到状态后会停在那里等命令。
   * 「写命令 → 等 seq 涨」就是一次完整的回合交互。
   *
   * 命令前后的两份状态顺手做一次 diff（`noteProgress`）：开局 / 进新一幕 / 死 / 通关
   * 都是「结果」，值得她自己以后翻得到；出牌、选牌那些过程不记。
   */
  async command(line) {
    if (this.gamePid === null) throw new Error('游戏没启动。');
    const seqBefore = await this.seq();
    /** 命令前的状态：只用来判「这一下发生了什么」，拿不到就不判 */
    const before = await this.state();
    await writeFile(this.commandPath, String(line).trim(), 'utf8');

    const deadline = Date.now() + Number(this.cfg.commandTimeoutMs);
    let advanced = false;
    while (Date.now() < deadline) {
      const seq = await this.seq();
      if (seq > seqBefore) {
        this.lastSeq = seq;
        advanced = true;
        break;
      }
      await sleep(200);
    }

    // 超时不等于失败：游戏可能卡在动画 / 还在等别的东西。返回当前状态，让上层如实说。
    if (!advanced) {
      this.logger?.warn?.(`[STS] 命令「${line}」没等到新状态（${this.cfg.commandTimeoutMs}ms）`);
    }

    const next = await this.state();
    this.noteProgress(before, next);
    return next;
  }

  /**
   * 状态 diff 记账（经历层没接上 / 写失败都不影响她继续玩）。
   * @param {any} before
   * @param {any} after
   */
  noteProgress(before, after) {
    if (typeof this.noteExperience !== 'function') return;
    try {
      noteSpireProgress(this.noteExperience, before, after);
    } catch {
      /* 记经历失败不能反过来打断这一局 */
    }
  }

  /** 停止游戏（连同它的桥子进程） */
  async stop() {
    if (this.gamePid === null) return;
    const pid = this.gamePid;
    this.gamePid = null;
    try {
      // /T 连子进程（桥）一起杀，否则桥会变成孤儿继续占着目录
      await this.killer(pid);
      this.logger?.info?.(`[STS] 游戏已停止（pid=${pid}）`);
    } catch {
      /* 进程可能已退出 */
    }
    await sleep(300);
  }

  /** 给私聊轮的一句现状（和 MC 的 brief 对齐） */
  async brief() {
    if (this.gamePid === null) return null;
    const state = await this.state();
    if (!state) return '游戏进程在，但还没收到状态。';
    const game = state.game_state;
    if (!game) return '还在主菜单（没开局）。';

    const parts = [
      `${game.class ?? '?'} · 第 ${game.act ?? '?'} 幕 / 第 ${game.floor ?? '?'} 层`,
      `HP ${game.current_hp ?? '?'}/${game.max_hp ?? '?'}`,
      `金币 ${game.gold ?? '?'}`,
      `界面 ${game.screen_type ?? '?'}`,
    ];
    const combat = game.combat_state;
    if (combat) {
      const monsters = (combat.monsters ?? [])
        .filter((monster) => (monster.current_hp ?? 0) > 0)
        .map((monster) => `${monster.name}(${monster.current_hp}/${monster.max_hp})`);
      if (monsters.length > 0) parts.push(`敌人：${monsters.join('、')}`);
      if (combat.turn !== undefined) parts.push(`回合 ${combat.turn}`);
    }
    return parts.join(' · ');
  }
}