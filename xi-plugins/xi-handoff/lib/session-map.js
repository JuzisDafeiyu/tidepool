// @ts-check
/**
 * 「QQ 会话 → dsh 会话」的映射（B 方案 Phase 2，橘子 20261104 定 A）
 *
 * 橘子定的：**QQ 侧不动**，`privateSessionId` 永远是 `private:100000001`；
 * 滚动只换插件内部「当前 dsh 会话」指向哪一条。
 *
 * 文件：`data/handoff/session-map.json`
 *   `{ "<QQ 会话 seed>": { "current": "xi-main:2026-11", "previous": ["xi-main:2026-10"], "updatedAt": 169… } }`
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function createSessionMap(options = {}) {
  const file = String(options.file ?? 'data/handoff/session-map.json');
  const now = options.now ?? Date.now;
  const log = options.logger ?? { warn: () => {}, debug: () => {} };

  let cache = /** @type {Record<string, any>} */ ({});

  async function load() {
    try {
      const text = await readFile(file, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') cache = parsed;
    } catch {
      cache = {};
    }
    return cache;
  }

  async function flush() {
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(cache, null, 2), 'utf8');
      return true;
    } catch (error) {
      log.warn(`会话映射写入失败：${String(error)}`);
      return false;
    }
  }

  return {
    load,
    flush,

    /** 当前该用哪条 dsh 会话；没映射过就是 base 本身 */
    current(baseSessionId) {
      const base = String(baseSessionId ?? 'xi-main');
      const entry = cache[base];
      const current = typeof entry?.current === 'string' ? entry.current.trim() : '';
      return current || base;
    },

    /**
     * 第一次见到这条基础会话时记一个起点（跨月 / 45 天要有个参照）。
     * 已有起点就不动，返回它的毫秒数。
     * @param {string} baseSessionId
     * @param {number} at
     */
    async ensure(baseSessionId, at) {
      const base = String(baseSessionId ?? 'xi-main');
      const entry = cache[base] && typeof cache[base] === 'object' ? cache[base] : {};
      if (typeof entry.startedAt === 'number' && entry.startedAt > 0) return entry.startedAt;
      cache[base] = { ...entry, current: entry.current ?? base, startedAt: at, updatedAt: now() };
      await flush();
      return at;
    },

    /**
     * 换到新一条：把旧的记进 previous（只增不改），current 指过去。
     * @param {string} baseSessionId
     * @param {string} nextSessionId
     */
    async roll(baseSessionId, nextSessionId) {
      const base = String(baseSessionId ?? 'xi-main');
      const next = String(nextSessionId ?? '').trim();
      if (!next || next === base) return false;
      const entry = cache[base] && typeof cache[base] === 'object' ? cache[base] : {};
      const previous = Array.isArray(entry.previous) ? entry.previous.slice() : [];
      if (entry.current && entry.current !== next) previous.push(entry.current);
      cache[base] = {
        current: next,
        previous: [...new Set(previous)],
        // 新会话从这一刻开始算年龄（换完就从零计）
        startedAt: now(),
        updatedAt: now(),
      };
      return flush();
    },

    /** 这一条是不是已经滚过（用于判断要不要走交接块） */
    hasRolled(baseSessionId) {
      const entry = cache[String(baseSessionId ?? 'xi-main')];
      return Boolean(entry?.current);
    },
  };
}