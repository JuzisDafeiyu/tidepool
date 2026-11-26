// @ts-check
/**
 * 星露谷文件桥（Node 侧）——等价搬自旧栈 `src/stardew/bridge.ts`
 *
 * 协议：
 *   游戏进程（SMAPI mod）
 *     ├─ 每 ~200ms 原子写 state.json + state.seq += 1
 *     └─ 每 ~150ms 轮询 command.txt → 读到即删 → 执行 → 把回执写回 state.json 的 lastAction
 *
 *   本文件
 *     ├─ 发命令：原子写 command.txt，带自增 actionId
 *     ├─ 等结果：轮询 state.lastAction.id 匹配（**超时不算失败**，返回当前状态）
 *     └─ 判心跳：state.at 距现在多久（> 阈值 = 卡住 / 崩了）
 *
 * 硬约束：
 *   ① 全部 UTF-8 **无 BOM**；② 原子写：先写 `.tmp` 再 rename；③ 同 actionId 不重复执行；
 *   ④ 急停 `data/STV_STOP` 存在 → 不发命令。
 */
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { noteStardewDay } from './experience.js';

const STATE_FILE = 'state.json';
const SEQ_FILE = 'state.seq';
const COMMAND_FILE = 'command.txt';
const CHAT_FILE = 'chat.jsonl';
const POLL_MS = 120;

/**
 * @param {{dir:string, logger:any, stopFile?:string, heartbeatTimeoutMs?:number, now?:()=>number, noteExperience?:(entry:any)=>void}} options
 */
export class StvBridge {
  constructor(options) {
    this.options = options;
    this.logger = options.logger;
    this.dir = resolve(options.dir);
    this.stopFile = resolve(options.stopFile ?? 'data/STV_STOP');
    this.heartbeatTimeoutMs = Math.max(1_000, Number(options.heartbeatTimeoutMs) || 30_000);
    this.now = options.now ?? Date.now;
    /** 经历层的落笔口：没接上就是 undefined，那就什么都不记 */
    this.noteExperience = options.noteExperience;
    /** 上一份状态里的「哪一季第几天」：过天靠它判 */
    this.lastDaySource = null;
    this.lastId = 0;
    this.lastAt = 0;
    this.lastSeq = -1;
    this.regressionAt = 0;
    this.regressionDetail = '';
  }

  get dirPath() {
    return this.dir;
  }

  /** 急停：`data/STV_STOP` 在，就不叫醒、不发任何命令 */
  async stopRequested() {
    try {
      await stat(this.stopFile);
      return true;
    } catch {
      return false;
    }
  }

  /** 读一次状态；文件还没有 / 坏了都返回 null */
  async read() {
    let raw;
    try {
      const text = await readFile(join(this.dir, STATE_FILE), 'utf8');
      raw = JSON.parse(text);
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const seq = (await this.readSeq()) ?? Number(raw.seq ?? 0);
    /** @type {any} */
    const state = {
      at: Number(raw.at ?? 0),
      seq: Number.isFinite(seq) ? seq : 0,
      inGame: raw.inGame === true,
      actionable: raw.actionable === true,
    };

    if (typeof raw.menu === 'string' && raw.menu) state.menu = raw.menu;
    if (raw.time && typeof raw.time === 'object') state.time = raw.time;
    if (raw.player && typeof raw.player === 'object') state.player = raw.player;
    if (Array.isArray(raw.inventory)) state.inventory = raw.inventory;
    if (Array.isArray(raw.nearby)) state.nearby = raw.nearby;

    // 老 mod 没有 standing / exits / walking / pid / held：缺就整段不出现，别凭空编
    if (raw.standing && typeof raw.standing === 'object') {
      state.standing = {
        x: Number(raw.standing.x ?? 0),
        y: Number(raw.standing.y ?? 0),
        tile: typeof raw.standing.tile === 'string' ? raw.standing.tile : '',
        diggable: raw.standing.diggable === true,
        tilled: raw.standing.tilled === true,
        ...(raw.standing.watered === true ? { watered: true } : {}),
        ...(typeof raw.standing.crop === 'string' && raw.standing.crop ? { crop: raw.standing.crop } : {}),
      };
    }
    if (Array.isArray(raw.exits)) {
      state.exits = raw.exits
        .filter((item) => item && typeof item.location === 'string')
        .map((item) => ({ location: item.location, x: Number(item.x ?? 0), y: Number(item.y ?? 0) }));
    }
    if (raw.walking && typeof raw.walking === 'object') {
      state.walking = {
        x: Number(raw.walking.x ?? 0),
        y: Number(raw.walking.y ?? 0),
        steps: Number(raw.walking.steps ?? 0),
      };
    }
    if (Number.isFinite(Number(raw.pid))) state.pid = Number(raw.pid);
    const receipt = normalizeReceipt(raw.lastAction);
    if (receipt) state.lastAction = receipt;
    if (raw.held && typeof raw.held === 'object') {
      state.held = {
        slot: Number(raw.held.slot ?? 0),
        name: typeof raw.held.name === 'string' ? raw.held.name : '',
      };
    }

    this.noteState(state.at, state.seq);
    this.noteDay(state);
    return state;
  }

  /**
   * 过天 / 换季：每次读状态顺手判一次（她真在游戏里过日子，不靠某个工具动作）。
   * 第一次读到天数只记下、不记账——不然一读档就凭空多一条「过了一天」。
   * 经历层没接上 / 写失败都静默跳过。
   *
   * @param {any} state
   */
  noteDay(state) {
    const before = this.lastDaySource;
    this.lastDaySource = { inGame: state?.inGame === true, time: state?.time };
    if (typeof this.noteExperience !== 'function') return;
    try {
      noteStardewDay(this.noteExperience, before, state);
    } catch {
      /* 记经历失败不影响这一次读状态 */
    }
  }

  /** 状态在倒退 = 可能有两个实例抢写同一个桥目录 */
  noteState(at, seq) {
    const prevAt = this.lastAt;
    const prevSeq = this.lastSeq;
    this.lastAt = Math.max(prevAt, at);
    this.lastSeq = Math.max(prevSeq, seq);
    if (prevSeq < 0 || prevAt <= 0) return;
    if (seq >= prevSeq && at >= prevAt - 2_000) return;

    const now = this.now();
    if (this.regressionAt !== 0 && now - this.regressionAt < 60_000) return;

    this.regressionAt = now;
    this.regressionDetail = `seq ${prevSeq}→${seq}、状态时间往回 ${Math.max(0, Math.round((prevAt - at) / 1000))} 秒`;
    this.logger?.warn?.(
      `星露谷状态在倒退（${this.regressionDetail}）：可能有第二个游戏实例在往同一个桥目录写`,
    );
  }

  get lastRegression() {
    if (this.regressionAt === 0) return null;
    return { at: this.regressionAt, detail: this.regressionDetail };
  }

  async readSeq() {
    try {
      const text = (await readFile(join(this.dir, SEQ_FILE), 'utf8')).trim();
      const value = Number(text);
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  /** 桥还活着吗：状态存在且 `at` 在超时窗口内 */
  async alive() {
    const state = await this.read();
    if (!state) return { ok: false, detail: `没找到 ${join(this.dir, STATE_FILE)}（mod 可能没加载）` };

    const age = this.now() - state.at;
    if (age > this.heartbeatTimeoutMs) {
      return {
        ok: false,
        detail: `状态 ${Math.round(age / 1000)} 秒没更新（超过 ${Math.round(this.heartbeatTimeoutMs / 1000)} 秒）`,
      };
    }
    return { ok: true, detail: `seq ${state.seq}，${Math.max(0, Math.round(age / 1000))} 秒前更新` };
  }

  /**
   * 发一条命令：原子写 `command.txt`（一行 JSON），返回 `actionId`。
   * 急停时拒发（返回 0）。
   */
  async send(command) {
    if (await this.stopRequested()) {
      this.logger?.info?.('急停标记存在，不发送星露谷命令');
      return 0;
    }

    // actionId 对齐 mod 记得的最后一条，避免 Node 重启后从 1 重来被判成「重发」
    if (this.lastId === 0) {
      const state = await this.read().catch(() => null);
      const last = normalizeReceipt(state?.lastAction)?.id ?? 0;
      this.lastId = last > 0 ? last : this.now() % 1_000_000_000;
      this.logger?.debug?.(`星露谷 actionId 起点对齐到 ${this.lastId}`);
    }

    const id = ++this.lastId;
    const envelope = { ...command, id };
    await writeTextAtomic(join(this.dir, COMMAND_FILE), `${JSON.stringify(envelope)}\n`);
    this.logger?.debug?.(`星露谷命令已写：${JSON.stringify(envelope)}`);
    return id;
  }

  /** 等某条命令的回执；超时不算失败，返回 null */
  async waitForAction(id, timeoutMs = 8_000) {
    if (id <= 0) return null;

    const deadline = this.now() + Math.max(200, timeoutMs);
    while (this.now() < deadline) {
      const state = await this.read();
      const receipt = normalizeReceipt(state?.lastAction);
      if (receipt && receipt.id === id) return receipt;
      await sleep(POLL_MS);
    }
    this.logger?.debug?.(`星露谷命令 ${id} 没等到回执（超时不算失败）`);
    return null;
  }

  /** 发命令 + 等回执；detail 永远是人话 */
  async run(command, timeoutMs = 8_000) {
    const id = await this.send(command);
    if (id === 0) return { ok: false, detail: '急停中（data/STV_STOP 存在），没执行', id: 0 };

    // 写进文件就算发出去了：回执超时不该让它再补发一次
    const receipt = await this.waitForAction(id, timeoutMs);
    if (!receipt) {
      return { ok: false, detail: `命令 ${id} 没等到回执（游戏可能正忙，看状态确认一下）`, id };
    }
    return { ok: receipt.ok, detail: receipt.detail, id };
  }

  /** 读最近的游戏内聊天；只取 sinceMs 之后、最多 limit 条 */
  async readChats(sinceMs, limit = 10) {
    let text;
    try {
      text = await readFile(join(this.dir, CHAT_FILE), 'utf8');
    } catch {
      return [];
    }

    /** @type {{at:number,from:string,text:string}[]} */
    const lines = [];
    for (const raw of text.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed.text !== 'string' || typeof parsed.at !== 'number') continue;
        if (parsed.at < sinceMs) continue;
        lines.push({ at: parsed.at, from: parsed.from ?? '?', text: parsed.text });
      } catch {
        // mod 正在写的时候可能读到半行
      }
    }
    return lines.slice(-limit);
  }

  /** 清掉桥目录里的旧文件（重开一局前调） */
  async resetFiles() {
    await Promise.all([
      rm(join(this.dir, STATE_FILE), { force: true }).catch(() => undefined),
      rm(join(this.dir, SEQ_FILE), { force: true }).catch(() => undefined),
      rm(join(this.dir, COMMAND_FILE), { force: true }).catch(() => undefined),
    ]);
  }
}

/** 回执字段名归一化：mod 可能写 `id/ok/detail`，也可能写 `Id/Ok/Detail` */
function normalizeReceipt(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id ?? raw.Id);
  if (!Number.isFinite(id)) return null;
  return {
    id,
    ok: Boolean(raw.ok ?? raw.Ok),
    detail: String(raw.detail ?? raw.Detail ?? ''),
  };
}

/** 原子写：先写 `.tmp` 再 rename，避免游戏正好读到半截 */
async function writeTextAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, file);
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}