// @ts-check
/**
 * 日记本（等价搬自旧栈 src/journal/store.ts）
 *
 * 故意不用数据库：一个按月滚动的 .jsonl，一行一条，双击就能读、grep 就能搜、拷走就是备份。
 * 只追加不修改——写歪了也是真实的一部分。
 * 不数每日条数：想写几条写几条，不劝也不拦，写不写只由她自己决定。
 *
 * 文件：data/journal/journal-YYYY-MM.jsonl
 * 字段：{ time, mood?, content }
 */
import fs from 'node:fs/promises';
import { join, resolve } from 'node:path';

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

/** 本地时区 ISO，带偏移量，方便排序也方便人看 */
export function formatLocalIso(date) {
  const pad = (value) => String(value).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const hours = pad(Math.floor(Math.abs(offset) / 60));
  const minutes = pad(Math.abs(offset) % 60);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${hours}:${minutes}`
  );
}

/** 忽略大小写、全角半角统一，再比较 */
function normalize(value) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, '').trim();
}

function clampLimit(limit) {
  const value = Math.round(limit ?? DEFAULT_LIMIT);
  return Math.min(MAX_LIMIT, Math.max(1, value));
}

/**
 * 查账用：文件现在多大（不存在算 0）。
 *
 * 为什么用「字节数差」而不是「读末尾再比对」：
 * 日记 / 经历可能被两个会话同时写（QQ 一个、界面一个），读完尾巴的瞬间别人正好追加，
 * 就会被误判成「没写进去」→ 再补写一次 → **一条日记变两条**。那比漏检更糟。
 * 追加只发生在末尾，所以 `写完 - 写前 == 这行的字节数` 已经足以证明它进去了。
 * 只证明「进了文件」，**不证明已刷盘**（fsync 是另一件事，现在不做）。
 *
 * @param {string} file
 * @returns {Promise<number>}
 */
async function fileSizeOf(file) {
  try {
    return (await fs.stat(file)).size;
  } catch {
    return 0;
  }
}

export class JournalStore {
  constructor(options) {
    this.options = options;
    this.dir = resolve(options.dir);
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
  }

  /**
   * 追加一条。
   * 只有空内容拒收、超长截断；**不数当日条数**，想写几条写几条。
   * @param {string} content
   * @param {string} [mood]
   * @param {{private?: boolean}} [options] 标了 private 的只有她自己看得到（设计第十节）
   */
  async write(content, mood, options = {}) {
    const text = String(content ?? '').trim();
    if (!text) return { written: false, message: '这会儿没什么想写的，就不写了。' };

    const entry = {
      time: formatLocalIso(new Date()),
      content: text.slice(0, this.options.maxChars ?? 200),
      ...(mood && String(mood).trim() ? { mood: String(mood).trim().slice(0, 20) } : {}),
      // 只在标了的时候写这个字段：老条目没有它，读侧一律当「可见」
      ...(options.private === true ? { private: true } : {}),
    };

    await fs.mkdir(this.dir, { recursive: true });
    const file = this.fileFor(entry.time);
    const line = `${JSON.stringify(entry)}\n`;
    const expected = Buffer.byteLength(line, 'utf8');
    const before = await fileSizeOf(file);
    await fs.appendFile(file, line, 'utf8');
    if ((await fileSizeOf(file)) - before === expected) return { written: true, entry };

    // 一个字节都没进去：再试一次（只在「没写进去」时重试，尺寸不对就不补写，免得写重）
    await fs.appendFile(file, line, 'utf8').catch(() => undefined);
    if ((await fileSizeOf(file)) - before === expected) return { written: true, entry };

    /** @type {any} */ (this.options).logger?.warn?.(
      `日记写盘对不上：期望 +${expected} 字节，实际没长到 —— ${file}`,
    );
    return { written: false, message: '这笔好像没落下来……你再说一次，我重写。' };
  }

  /**
   * 订正一行。
   *
   * 本子本来是**只追加不修改**（写歪了也是真实的一部分）。这个口子只留给「明摆着的错字 /
   * 记错了」这类订正：旧内容**整行先抄进 `_history/`**，再把正文那一行改掉——改错了还能翻回来。
   *
   * @param {{time: string, prev?: string, content?: string, mood?: string}} patch
   * @returns {Promise<{amended: boolean, entry?: any, message?: string}>}
   */
  async amend(patch) {
    const time = String(patch?.time ?? '').trim();
    if (!time) return { amended: false, message: '没说是哪一条' };

    const file = this.fileFor(time);
    let raw = '';
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      return { amended: false, message: '没找到这一条（这个月还没有日记）' };
    }

    const lines = raw.split('\n');
    let index = -1;
    /** @type {any} */
    let old = null;
    /*
     * 光凭 time 定位不行：两句话在同一秒写下去，time 就撞了（面板会改错行）。
     * 所以还要比对原来的内容（`prev`）。同一秒又同内容的极小概率下取**最后一条**——
     * 那是刚写下的那条，也正是她看着要改的那条。
     */
    const prev = patch?.prev === undefined ? null : String(patch.prev);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed?.time !== time) continue;
        if (prev !== null && String(parsed?.content ?? '') !== prev) continue;
        index = i;
        old = parsed;
      } catch {
        // 坏行跳过（和 readAll 一个口径）
      }
    }
    if (index < 0 || !old) return { amended: false, message: '没找到这一条（可能已经改过或删掉了）' };

    const content = patch?.content === undefined ? String(old.content ?? '') : String(patch.content).trim();
    if (!content) return { amended: false, message: '不能改成空的' };
    const mood = patch?.mood === undefined ? old.mood : String(patch.mood ?? '').trim();

    const entry = {
      ...old,
      content: content.slice(0, this.options.maxChars ?? 200),
    };
    if (mood) entry.mood = String(mood).slice(0, 20);
    else delete entry.mood;

    // 先留旧行（改错能翻回来），再动正文
    try {
      const historyDir = join(this.dir, '_history');
      await fs.mkdir(historyDir, { recursive: true });
      await fs.appendFile(
        join(historyDir, `journal-${time.slice(0, 7)}.jsonl`),
        `${JSON.stringify({ at: formatLocalIso(new Date()), action: 'amend', from: old, to: entry })}\n`,
        'utf8',
      );
    } catch (error) {
      this.options.logger?.warn?.(`日记旧行备份失败（继续改）：${String(error)}`);
    }

    lines[index] = JSON.stringify(entry);
    const tmp = `${file}.tmp`;
    await fs.writeFile(tmp, lines.join('\n'), 'utf8');
    await fs.rename(tmp, file);
    return { amended: true, entry };
  }

  /** 最近几条，时间倒序 */
  async recent(limit = DEFAULT_LIMIT) {
    const all = await this.readAll();
    return all.slice(-clampLimit(limit)).reverse();
  }

  /** 全部条目（时间正序），给向量索引全量重建用 */
  async all() {
    return this.readAll();
  }

  /**
   * 检索：中文子串匹配，不做分词。
   * 多关键词空格分隔，命中任一即算，全中的排前面。
   */
  async search(options = {}) {
    const keywords = String(options.keyword ?? '')
      .split(/\s+/)
      .map((item) => normalize(item))
      .filter(Boolean);

    const from = options.from?.getTime() ?? Number.NEGATIVE_INFINITY;
    const to = options.to?.getTime() ?? Number.POSITIVE_INFINITY;
    const limit = clampLimit(options.limit);

    const scored = [];
    for (const entry of await this.readAll()) {
      const at = new Date(entry.time).getTime();
      if (!Number.isFinite(at) || at < from || at > to) continue;

      if (keywords.length === 0) {
        scored.push({ entry, score: 0, at });
        continue;
      }

      const haystack = normalize(`${entry.content} ${entry.mood ?? ''}`);
      const hits = keywords.filter((word) => haystack.includes(word)).length;
      if (hits > 0) scored.push({ entry, score: hits, at });
    }

    return scored
      .sort((a, b) => b.score - a.score || b.at - a.at)
      .slice(0, limit)
      .map((item) => item.entry);
  }

  /** 总条数与最近一次时间：只注入这一行，不注入内容 */
  async stats() {
    const all = await this.readAll();
    const last = all.at(-1);
    return { count: all.length, lastAt: last ? new Date(last.time) : null };
  }

  /** 读全部，坏行跳过 */
  async readAll() {
    const names = await fs.readdir(this.dir).catch(() => []);
    const entries = [];

    for (const name of names.filter((item) => /^journal-\d{4}-\d{2}\.jsonl$/.test(item)).sort()) {
      const text = await fs.readFile(join(this.dir, name), 'utf8').catch(() => '');
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed?.content && parsed?.time) entries.push(parsed);
        } catch {
          // 半截行、手改坏的行都跳过，不让一条坏数据毁掉整本日记
          this.options.logger?.warn?.(`日记有一行读不出来，已跳过：${name}`);
        }
      }
    }

    return entries.sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());
  }

  fileFor(time) {
    return join(this.dir, `journal-${time.slice(0, 7)}.jsonl`);
  }
}
