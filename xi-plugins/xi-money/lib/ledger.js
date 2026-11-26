// @ts-check
/**
 * 她的账本（等价搬自旧栈 src/money/ledger.ts 的核心部分）
 *
 * **这是虚拟账本**：记的是「她名下的数字」，**不接任何真实支付**。
 * 真要花钱（Steam 卡 / 点卡）走审批 → 他手动买；代码里绝不碰真钱、不存支付密钥。
 *
 * 三个设计决定（照旧栈）：
 *   - **金额一律用「分」（整数）**：浮点数攒几周就会出现 0.30000000000000004；
 *   - **每周一自动发零花**：不用定时器，读写前检查一次周键（错了也不会重复发）；
 *   - **花超余额直接拒**：想买贵的东西只有两条路——攒够，或先「向他借」（记一笔账）。
 *
 * 第一版没搬的（依赖 token 成本统计，等 budget 那层再补）：
 *   `settleLastWeek`（上周 token 超支结算）、`reward`（省着用的奖励）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { yuanChinese } from './format.js';

/** 每周零花默认值（分）：10 元 */
const WEEKLY_POCKET_FEN = 1_000;

/** 本周一的日期（YYYY-MM-DD）——用「周一」当周界，跨月也不会错 */
export function weekKey(now = Date.now()) {
  const date = new Date(now);
  const day = date.getDay(); // 0 = 周日
  const offset = day === 0 ? 6 : day - 1;
  const monday = new Date(date);
  monday.setDate(date.getDate() - offset);
  const pad = (v) => String(v).padStart(2, '0');
  return `${monday.getFullYear()}-${pad(monday.getMonth() + 1)}-${pad(monday.getDate())}`;
}

export class MoneyLedger {
  constructor(options) {
    this.stateFile = options.stateFile;
    this.ledgerFile = options.ledgerFile;
    this.weeklyPocketFen = Number(options.weeklyPocketFen ?? WEEKLY_POCKET_FEN);
    this.logger = options.logger;
    this.state = { balanceFen: 0, allowanceWeek: '', totalAllowanceFen: 0, goal: null };
  }

  async init() {
    try {
      const raw = await fs.readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.state = {
          balanceFen: Number(parsed.balanceFen ?? 0),
          allowanceWeek: String(parsed.allowanceWeek ?? ''),
          totalAllowanceFen: Number(parsed.totalAllowanceFen ?? 0),
          goal: parsed.goal && typeof parsed.goal === 'object' ? parsed.goal : null,
        };
      }
    } catch {
      /* 没有账本就从 0 开始 */
    }
    await this.ensureWeekly();
  }

  /** 余额（分） */
  balanceFen() {
    return this.state.balanceFen;
  }

  /** 余额人话：「十二元」 */
  balanceYuan() {
    return yuanChinese(this.state.balanceFen);
  }

  /** 他总共给过多少零花（分） */
  totalAllowanceFen() {
    return this.state.totalAllowanceFen;
  }

  /**
   * 跨周了就发这周的零花。
   * @returns 是否真的发了（调用方可以据此触发一次「warm」情绪）
   */
  async ensureWeekly(now = Date.now()) {
    const key = weekKey(now);
    if (this.state.allowanceWeek === key) return false;

    this.state.allowanceWeek = key;
    this.state.balanceFen += this.weeklyPocketFen;
    this.state.totalAllowanceFen += this.weeklyPocketFen;
    await this.appendEntry({
      at: now,
      kind: 'income',
      amountFen: this.weeklyPocketFen,
      category: 'allowance',
      note: `这周的零花钱（${key}）`,
      balanceAfter: this.state.balanceFen,
    });
    await this.persist();
    this.logger?.info?.(`发零花：${yuanChinese(this.weeklyPocketFen)}，余额 ${this.balanceYuan()}`);
    return true;
  }

  /**
   * 记一笔（花的钱不能超过余额；想超支只能「向他借」）。
   * @param {{kind:'income'|'expense', amountFen:number, category:string, note?:string, approvedBy?:string}} entry
   */
  async record(entry) {
    await this.ensureWeekly();
    const amountFen = Math.round(Number(entry.amountFen ?? 0));
    if (!Number.isFinite(amountFen) || amountFen <= 0) throw new Error('金额不对');

    if (entry.kind === 'expense' && amountFen > this.state.balanceFen) {
      throw new Error(
        `不够啦：余额 ${this.balanceYuan()}，这笔要 ${yuanChinese(amountFen)}` +
          `（想买的话可以先记一笔「向他借」）`,
      );
    }

    this.state.balanceFen += entry.kind === 'income' ? amountFen : -amountFen;
    const line = {
      at: Date.now(),
      kind: entry.kind,
      amountFen,
      category: String(entry.category ?? 'other'),
      note: String(entry.note ?? ''),
      balanceAfter: this.state.balanceFen,
      ...(entry.approvedBy ? { approvedBy: String(entry.approvedBy) } : {}),
    };
    await this.appendEntry(line);
    await this.persist();
    return line;
  }

  /** 最近几笔流水（时间倒序） */
  async recentEntries(limit = 10) {
    let raw = '';
    try {
      raw = await fs.readFile(this.ledgerFile, 'utf8');
    } catch {
      return [];
    }
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .slice(-Math.max(1, limit))
      .reverse();
  }

  /** 人话描述余额 + 累计零花 */
  describeBalance() {
    const parts = [`现在余额 ${this.balanceYuan()}`];
    if (this.state.totalAllowanceFen > 0) {
      parts.push(`他到现在一共给过 ${yuanChinese(this.state.totalAllowanceFen)} 零花`);
    }
    const goal = this.getGoal();
    if (goal) {
      const weeks = this.goalWeeksRemaining();
      parts.push(
        `攒钱目标：${goal.item}（${yuanChinese(goal.priceFen)}）` +
          (weeks === null ? '' : `，照这个速度再攒 ${weeks} 周`),
      );
    }
    return parts.join('；');
  }

  /** 设一个攒钱目标 */
  setGoal(item, priceFen) {
    this.state.goal = {
      item: String(item ?? '').trim(),
      priceFen: Math.round(Number(priceFen ?? 0)),
      createdAt: Date.now(),
    };
    void this.persist();
    return this.state.goal;
  }

  clearGoal() {
    this.state.goal = null;
    void this.persist();
  }

  getGoal() {
    return this.state.goal ?? null;
  }

  /** 照现在的零花速度还要几周（余额已经够就 0；没目标/没零花就 null） */
  goalWeeksRemaining() {
    const goal = this.getGoal();
    if (!goal) return null;
    const gap = goal.priceFen - this.state.balanceFen;
    if (gap <= 0) return 0;
    if (this.weeklyPocketFen <= 0) return null;
    return Math.ceil(gap / this.weeklyPocketFen);
  }

  async appendEntry(line) {
    try {
      await fs.mkdir(path.dirname(this.ledgerFile), { recursive: true });
      await fs.appendFile(this.ledgerFile, `${JSON.stringify(line)}\n`, 'utf8');
    } catch {
      /* 流水写不进去不影响余额 */
    }
  }

  /** 原子写状态 */
  async persist() {
    try {
      await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      await fs.rename(tmp, this.stateFile);
    } catch {
      /* 落盘失败不影响内存状态 */
    }
  }
}
