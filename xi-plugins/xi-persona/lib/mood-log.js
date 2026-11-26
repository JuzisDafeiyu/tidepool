// @ts-check
/**
 * 心情时间线（从旧栈 `src/persona/mood-log.ts` 等价搬）。
 *
 * 三条硬线：只写不读（不回填 MoodState）、数值只落盘不进提示词（人话口径与 phrase 一致）、
 * 失败静默。写入是「缓冲 + 合并」：同 kind 同 reason 窗口内只落一行、repeat 累加。
 */
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/;

function normalizeReason(reason) {
  return String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

/** 本地时区 ISO，带偏移量 */
function localIso(date) {
  const pad = (v) => String(v).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function round1(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

function monthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseEntry(text) {
  try {
    const item = JSON.parse(text);
    if (!item || typeof item.at !== 'string' || typeof item.kind !== 'string') return null;
    const after = item.after;
    if (!after || typeof after !== 'object') return null;
    return {
      at: item.at,
      kind: item.kind,
      ...(typeof item.reason === 'string' && item.reason ? { reason: item.reason } : {}),
      delta: num(item.delta),
      after: { energy: num(after.energy), valence: num(after.valence), sulk: num(after.sulk), distress: num(after.distress) },
      repeat: typeof item.repeat === 'number' && item.repeat > 0 ? item.repeat : 1,
    };
  } catch {
    return null;
  }
}

export class MoodLog {
  constructor(settings, logger) {
    this.dir = settings.dir;
    this.mergeMs = Math.max(0, settings.mergeMinutes) * 60_000;
    this.maxRead = Math.max(1, settings.maxRead);
    this.logger = logger;
    this.pending = null;
    this.timer = null;
    this.queue = Promise.resolve();
    this.warned = false;
  }

  get readLimit() {
    return this.maxRead;
  }

  /** 记一件事：同 kind 同 reason 窗口内合并（repeat 累加） */
  append(input) {
    const at = input.at.getTime();
    const kind = input.kind;
    const reason = normalizeReason(input.reason);

    if (
      this.pending &&
      this.pending.kind === kind &&
      this.pending.reason === reason &&
      at - this.pending.firstAt < this.mergeMs
    ) {
      this.pending.at = input.at;
      this.pending.delta = input.delta;
      this.pending.after = input.after;
      this.pending.repeat += 1;
      this.scheduleFlush();
      return;
    }

    void this.flush();
    this.pending = { at: input.at, firstAt: at, kind, reason, delta: input.delta, after: input.after, repeat: 1 };
    this.scheduleFlush();
  }

  /** 按时间窗 / 关键词翻历史（回忆侧唯一读入口） */
  async read(query = {}) {
    const limit = Math.max(1, query.limit ?? 20);
    const fromMs = query.from ? query.from.getTime() : Number.NEGATIVE_INFINITY;
    const toMs = query.to ? query.to.getTime() : Number.POSITIVE_INFINITY;
    const needle = normalizeReason(query.query);
    const fromMonth = query.from ? monthKey(query.from) : '';
    const toMonth = query.to ? monthKey(query.to) : '';

    let names;
    try {
      names = (await readdir(this.dir)).filter((n) => MONTH_FILE.test(n)).sort().reverse();
    } catch {
      return [];
    }

    const out = [];
    let scanned = 0;

    for (const name of names) {
      const month = name.slice(0, 7);
      if (fromMonth && month < fromMonth) break;
      if (toMonth && month > toMonth) continue;

      let raw;
      try {
        raw = await readFile(join(this.dir, name), 'utf8');
      } catch {
        continue;
      }

      const lines = raw.split('\n');
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const text = lines[i]?.trim();
        if (!text) continue;
        scanned += 1;
        if (scanned > this.maxRead) return out;

        const entry = parseEntry(text);
        if (!entry) continue;
        const at = Date.parse(entry.at);
        if (!Number.isFinite(at) || at < fromMs || at > toMs) continue;
        if (needle && !normalizeReason(entry.reason).includes(needle)) continue;
        out.push(entry);
        if (out.length >= limit) return out;
      }
    }

    return out;
  }

  async close() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  scheduleFlush() {
    if (this.timer) clearTimeout(this.timer);
    if (this.mergeMs <= 0) {
      this.timer = null;
      void this.flush();
      return;
    }
    const timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.mergeMs);
    timer.unref?.();
    this.timer = timer;
  }

  flush() {
    const entry = this.pending;
    this.pending = null;
    if (!entry) return this.queue;
    this.queue = this.queue.then(() => this.write(entry));
    return this.queue;
  }

  async write(entry) {
    const line = {
      at: localIso(entry.at),
      kind: entry.kind,
      ...(entry.reason ? { reason: entry.reason } : {}),
      delta: round1(entry.delta),
      after: {
        energy: round1(entry.after.energy),
        valence: round1(entry.after.valence),
        sulk: round1(entry.after.sulk),
        distress: round1(entry.after.distress),
      },
      repeat: entry.repeat,
    };
    try {
      await mkdir(this.dir, { recursive: true });
      await appendFile(this.fileFor(entry.at), `${JSON.stringify(line)}\n`, 'utf8');
    } catch (error) {
      if (!this.warned) {
        this.warned = true;
        this.logger?.warn?.(`心情时间线写不进去（后续静默）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  fileFor(at) {
    const month = String(at.getMonth() + 1).padStart(2, '0');
    return join(this.dir, `${at.getFullYear()}-${month}.jsonl`);
  }
}
