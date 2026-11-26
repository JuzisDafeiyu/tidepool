// @ts-check
/**
 * token 计量（照旧栈 src/cost/meter.ts 的口径，数据源换成 dsh 的投影缓存）
 *
 * 三条红线（旧栈原文，一条不改）：
 *   - **不做降级阶梯**：只有记账，没有任何「预算剩余」驱动的行为开关；
 *   - **不改她的行为**：计量失败也只是少一行日志，绝不影响对话；
 *   - **不把计费状态喂给模型**：这个模块的产物只给日志和 `cost_*` 工具看。
 *
 * 数据源：`~/.dsh/storages/session_projcache/sessions/*.json`
 *   → `record.rows.tokenUsage.val.totals` = { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
 *
 * 这是 dsh 给 UI 渲染「本轮用量」用的投影缓存（实测字段与截图一致）。
 * 它是**累积值**，所以这里按会话做增量：新 totals − 上次 totals = 这段时间的用量。
 * 读不到（dsh 换版本 / 文件被清）就静默跳过，不影响任何东西。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** dsh 投影缓存的默认位置 */
export function defaultProjCacheDir() {
  return path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions');
}

/**
 * 单价（元 / 百万 token），deepseek-flash（DeepSeek-V4.1-Flash-1017）。
 *
 * 官方价目表（20261104 核对 api-docs）：空闲时段是高峰的一半。
 *   - 高峰：北京时间 8:00–22:00（七天都算，不分工作日/周末/节假日）
 *   - 22:00–8:00 空闲
 * 旧值（0.5 / 2 / 8）是错的：缓存命中按 0.5 算，把 446 元算成了实际十倍。
 * 缓存写入 DeepSeek 目前不单独收，留 0。
 */
export const PRICE_PER_MILLION = {
  peak: { cacheRead: 0.04, uncached: 2, output: 8, cacheWrite: 0 },
  offPeak: { cacheRead: 0.02, uncached: 1, output: 4, cacheWrite: 0 },
};

/** 高峰时段（北京时间，小时，左闭右开）。橘子 20261105 定：8–22 高峰、22–8 空闲，七天一个样 */
export const PEAK_WINDOWS = [[8, 22]];

/** 这一刻是不是高峰 */
export function isPeak(at = Date.now()) {
  const beijing = new Date(at + 8 * 3_600_000);
  const hour = beijing.getUTCHours() + beijing.getUTCMinutes() / 60;
  return PEAK_WINDOWS.some(([start, end]) => hour >= start && hour < end);
}

/** 这一刻适用的单价表 */
export function priceOf(at = Date.now()) {
  return isPeak(at) ? PRICE_PER_MILLION.peak : PRICE_PER_MILLION.offPeak;
}

/** 一份用量换成钱（元）；at 决定用高峰价还是空闲价 */
export function yuanOf(buckets, at = Date.now()) {
  const p = priceOf(at);
  const total =
    (buckets?.cacheRead ?? 0) * p.cacheRead +
    (buckets?.uncached ?? 0) * p.uncached +
    (buckets?.output ?? 0) * p.output +
    (buckets?.cacheWrite ?? 0) * p.cacheWrite;
  return total / 1_000_000;
}

/** 本地日期 YYYY-MM-DD */
export function dayKey(at = new Date()) {
  const pad = (v) => String(v).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

export class CostMeter {
  constructor(options) {
    this.usageFile = options.usageFile;
    this.snapshotFile = options.snapshotFile;
    this.projDir = options.projDir ?? defaultProjCacheDir();
    this.logger = options.logger;
    /** 上次见到的每个会话的 totals */
    this.snapshot = {};
  }

  async init() {
    try {
      this.snapshot = JSON.parse(await fs.readFile(this.snapshotFile, 'utf8')) ?? {};
    } catch {
      this.snapshot = {};
    }
  }

  /**
   * 扫一遍投影缓存，把「增量」落进 usage.jsonl。
   * @returns 这次记下的增量条目（可能为空数组）
   */
  async collect(now = Date.now()) {
    let files = [];
    try {
      files = (await fs.readdir(this.projDir)).filter((f) => f.endsWith('.json'));
    } catch {
      return []; // dsh 目录不在（比如换了机器/版本）——静默
    }

    const entries = [];
    for (const file of files) {
      const full = path.join(this.projDir, file);
      let totals = null;
      try {
        const raw = await fs.readFile(full, 'utf8');
        const parsed = JSON.parse(raw);
        totals = parsed?.record?.rows?.tokenUsage?.val?.totals ?? null;
      } catch {
        continue; // 半截文件 / 结构变了：跳过这一个
      }
      if (!totals) continue;

      const id = file.replace(/\.json$/, '');
      const prev = this.snapshot[id] ?? { uncached: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const delta = {
        uncached: Math.max(0, (totals.uncachedInputTokens ?? 0) - prev.uncached),
        output: Math.max(0, (totals.outputTokens ?? 0) - prev.output),
        cacheRead: Math.max(0, (totals.cacheReadTokens ?? 0) - prev.cacheRead),
        cacheWrite: Math.max(0, (totals.cacheWriteTokens ?? 0) - prev.cacheWrite),
      };

      // 有增量才记（首次见到一个会话时 prev 全是 0，会把历史量一次记进来——
      // 这是**故意的**：那个会话之前烧的 token 也真实存在，只是我们没看见）
      if (delta.uncached || delta.output || delta.cacheRead || delta.cacheWrite) {
        entries.push({
          at: now,
          day: dayKey(new Date(now)),
          session: id,
          ...delta,
          yuan: yuanOf(delta, now),
        });
      }

      this.snapshot[id] = {
        uncached: totals.uncachedInputTokens ?? 0,
        output: totals.outputTokens ?? 0,
        cacheRead: totals.cacheReadTokens ?? 0,
        cacheWrite: totals.cacheWriteTokens ?? 0,
      };
    }

    if (entries.length) {
      await this.appendEntries(entries);
      await this.persistSnapshot();
    }
    return entries;
  }

  async appendEntries(entries) {
    try {
      await fs.mkdir(path.dirname(this.usageFile), { recursive: true });
      // 串行写，保证流水顺序（appendFile 并发不保证顺序，见 xi-observe 的坑）
      for (const entry of entries) {
        await fs.appendFile(this.usageFile, `${JSON.stringify(entry)}\n`, 'utf8');
      }
    } catch (error) {
      this.logger?.warn?.(`用量流水写入失败：${String(error)}`);
    }
  }

  async persistSnapshot() {
    try {
      await fs.mkdir(path.dirname(this.snapshotFile), { recursive: true });
      const tmp = `${this.snapshotFile}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.snapshot, null, 2), 'utf8');
      await fs.rename(tmp, this.snapshotFile);
    } catch {
      /* 快照写不进去只影响「下次会不会重复记」，不影响主流程 */
    }
  }

  /** 读最近多少天的流水 */
  async recent(days = 7, now = Date.now()) {
    const since = now - days * 86_400_000;
    let raw = '';
    try {
      raw = await fs.readFile(this.usageFile, 'utf8');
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
      .filter((e) => e && Number(e.at ?? 0) >= since);
  }

  /** 汇总最近 N 天 */
  async summary(days = 7) {
    const now = Date.now();
    const rows = await this.recent(days, now);
    const sum = { uncached: 0, output: 0, cacheRead: 0, cacheWrite: 0, yuan: 0, calls: rows.length };
    const byDay = new Map();

    for (const row of rows) {
      sum.uncached += row.uncached ?? 0;
      sum.output += row.output ?? 0;
      sum.cacheRead += row.cacheRead ?? 0;
      sum.cacheWrite += row.cacheWrite ?? 0;

      // 按这条流水的时间重算（峰谷价）：老流水里存的 yuan 是旧单价写的，不能信
      const yuan = yuanOf(row, Number(row.at ?? now));
      sum.yuan += yuan;

      const day = row.day ?? dayKey(new Date(row.at));
      const bucket = byDay.get(day) ?? { day, tokens: 0, yuan: 0 };
      bucket.tokens += (row.uncached ?? 0) + (row.output ?? 0) + (row.cacheRead ?? 0);
      bucket.yuan += yuan;
      byDay.set(day, bucket);
    }

    const totalInput = sum.uncached + sum.cacheRead;
    sum.cacheHitRate = totalInput > 0 ? sum.cacheRead / totalInput : 0;
    sum.byDay = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
    return sum;
  }

  /** 人话描述（给工具用） */
  async describe(days = 1) {
    const sum = await this.summary(days);
    const label = days === 1 ? '今天' : `最近 ${days} 天`;
    if (sum.calls === 0) return `${label}还没有用量记录。`;

    const lines = [
      `${label}：约 ${sum.yuan.toFixed(2)} 元`,
      `- 未缓存输入 ${sum.uncached.toLocaleString()} tok / 缓存读取 ${sum.cacheRead.toLocaleString()} tok` +
        `（命中率 ${(sum.cacheHitRate * 100).toFixed(1)}%）`,
      `- 输出 ${sum.output.toLocaleString()} tok`,
    ];
    if (sum.byDay.length > 1) {
      lines.push('- 按天：' + sum.byDay.map((d) => `${d.day.slice(5)} ${d.yuan.toFixed(2)}元`).join('，'));
    }
    lines.push('（按 deepseek-flash 峰谷价估算：高峰 0.04 / 2 / 8 元每百万 token，空闲减半；法定节假日按工作日算，可能略高）');
    return lines.join('\n');
  }
}
