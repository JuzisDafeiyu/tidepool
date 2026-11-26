// @ts-check
/**
 * 「自己玩的流水」读侧（等价搬自旧栈 `src/phone/play-journal.ts` 的 readPlayRounds）
 *
 * 手机域每玩一轮写一行：`data/phone/play-YYYYMMDD.jsonl` = `{ at, sessionId, text }`。
 * `play_history` 要把它和游戏流水并起来，所以只搬**读**，写还在 xi-phone 自己那边。
 *
 * 只按文件名精确拼路径（不扫目录）；`days` 默认 10、上限 400。
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** 本地日期键（与游戏流水一致：按本地日切） */
export function dayKeyOf(at) {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}${month}${day}`;
}

/**
 * @param {{ dir?:string }} [options]
 */
export function createPhoneJournal(options = {}) {
  let dir = options.dir && String(options.dir).trim() ? String(options.dir).trim() : 'data/phone';
  const absoluteDir = () => resolve(process.cwd(), dir);
  const fileOf = (/** @type {string} */ day) => join(absoluteDir(), `play-${day}.jsonl`);

  async function readDay(day) {
    let raw;
    try {
      raw = await readFile(fileOf(day), 'utf8');
    } catch {
      return [];
    }
    /** @type {Array<{at:number, lines:string[]}>} */
    const rows = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) continue;
        const text = String(parsed.text ?? '').trim();
        if (!text) continue;
        rows.push({ at: parsed.at, lines: [text] });
      } catch {
        // 坏行跳过
      }
    }
    return rows;
  }

  return {
    configure(nextDir) {
      const text = String(nextDir ?? '').trim();
      if (text) dir = text;
    },

    /**
     * 最近 N 天玩手机的记录（时间倒序）
     * @param {{ days?:number, limit?:number }} [opts]
     */
    async read(opts = {}) {
      const days = Math.min(Math.max(Math.round(opts.days ?? 10), 1), 400);
      const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);

      /** @type {Array<{at:number, lines:string[]}>} */
      const rows = [];
      for (let i = 0; i < days; i += 1) {
        const date = new Date();
        date.setHours(0, 0, 0, 0);
        date.setDate(date.getDate() - i);
        rows.push(...(await readDay(dayKeyOf(date.getTime()))));
      }
      return rows.sort((a, b) => b.at - a.at).slice(0, limit);
    },
  };
}