// @ts-check
/**
 * 「自己玩的流水」——每一轮玩完压成几行事实记下来
 * 照旧栈 `src/phone/play-journal.ts` 等价搬迁。
 *
 * 与经历层（note_moment）分工：
 *   - 经历层是她**有感觉**的那几句，要她主动记；
 *   - 这里是她**实际干过什么**（点开过哪些、发过什么、走到第几步），
 *     程序按动作自动整理，不代替她判断「好不好看」。
 */
import { appendFile, mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { dayKey, formatStamp } from './util.js';

/** 注入块抬头：说清来源，别让她把旧记录当成「正在发生」 */
const HEADER =
  '【最近几次自己玩的记录】（系统按我当时的动作整理的，不是让我复述；想翻更早的用 memory_recall）';
const MAX_ROUND_CHARS = 200;
const MAX_BRIEF_CHARS = 700;
const DEFAULT_BRIEF_ROUNDS = 3;

/**
 * @param {{dir:string, keepDays:number}} options
 */
export function createPlayJournal(options) {
  const playFile = (day) => join(options.dir, `play-${day}.jsonl`);

  async function pruneOldFiles(today) {
    const keepDays = options.keepDays;
    if (keepDays <= 0) return;

    const threshold = dayKey(Date.now() - keepDays * 24 * 60 * 60 * 1_000);
    try {
      const files = await readdir(options.dir);
      await Promise.all(
        files
          .filter((name) => /^play-\d{8}\.jsonl$/.test(name))
          .filter((name) => {
            const day = name.slice('play-'.length, 'play-'.length + 8);
            return day < threshold && day !== today;
          })
          .map((name) => unlink(join(options.dir, name)).catch(() => undefined)),
      );
    } catch {
      // 目录还不存在
    }
  }

  /**
   * 记一轮（失败静默）
   * @param {string} sessionId
   * @param {string[]} lines
   * @param {number} [at]
   */
  async function append(sessionId, lines, at = Date.now()) {
    const cleaned = lines.map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (cleaned.length === 0) return;

    const text = cleaned.join('；').slice(0, MAX_ROUND_CHARS);
    try {
      await mkdir(options.dir, { recursive: true });
      await appendFile(
        playFile(dayKey(at)),
        `${JSON.stringify({ at, sessionId, text })}\n`,
        'utf8',
      );
      await pruneOldFiles(dayKey(at));
    } catch {
      // 记不住不影响这一次玩手机
    }
  }

  /**
   * @param {string} day
   * @returns {Promise<Array<{at:number,lines:string[]}>>}
   */
  async function readDay(day) {
    try {
      const raw = await readFile(playFile(day), 'utf8');
      /** @type {Array<{at:number,lines:string[]}>} */
      const rows = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = /** @type {any} */ (JSON.parse(line));
          if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) continue;
          const text = String(parsed.text ?? '').trim();
          if (!text) continue;
          rows.push({ at: parsed.at, lines: [text] });
        } catch {
          // 坏行跳过
        }
      }
      return rows;
    } catch {
      return [];
    }
  }

  return {
    append,

    /**
     * 最近几轮（时间倒序）
     * @param {number} [limit]
     * @param {number} [at]
     * @returns {Promise<Array<{at:number,lines:string[]}>>}
     */
    async recentRounds(limit = DEFAULT_BRIEF_ROUNDS, at = Date.now()) {
      const days = [dayKey(at), dayKey(at - 86_400_000), dayKey(at - 172_800_000)];
      /** @type {Array<{at:number,lines:string[]}>} */
      const rows = [];
      for (const day of days) rows.push(...(await readDay(day)));

      return rows.sort((a, b) => b.at - a.at).slice(0, Math.max(1, Math.min(limit, 10)));
    },

    /**
     * 按天翻（看得更远）
     * @param {{days?:number, limit?:number}} [opts]
     * @returns {Promise<Array<{at:number,lines:string[]}>>}
     */
    async readRounds(opts = {}) {
      const days = Math.min(Math.max(Math.round(opts.days ?? 10), 1), 400);
      const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);

      /** @type {Array<{at:number,lines:string[]}>} */
      const rows = [];
      for (let i = 0; i < days; i += 1) {
        const date = new Date();
        date.setHours(0, 0, 0, 0);
        date.setDate(date.getDate() - i);
        rows.push(...(await readDay(dayKey(date.getTime()))));
      }
      return rows.sort((a, b) => b.at - a.at).slice(0, limit);
    },

    /**
     * 拼一段「最近几次自己玩了什么」；一条都没有时返回空串
     * @param {number} [limit]
     * @returns {Promise<string>}
     */
    async brief(limit = DEFAULT_BRIEF_ROUNDS) {
      const rounds = await this.recentRounds(limit);
      if (rounds.length === 0) return '';

      const lines = rounds.map((round) => `- ${formatStamp(new Date(round.at))}：${round.lines[0]}`);
      return [HEADER, ...lines].join('\n').slice(0, MAX_BRIEF_CHARS);
    },
  };
}