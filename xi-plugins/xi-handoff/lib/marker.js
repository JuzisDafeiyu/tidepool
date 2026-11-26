// @ts-check
/**
 * 交接块「只注一次」的标记（B 方案 Phase 2，橘子 20261104 定 C）
 *
 * 换到新会话后，第一条用户消息时要把他俩的「上次说到哪」注入一次；
 * 注入过就不再注——否则新人设每轮都念一遍「上次说到…」，像念稿。
 *
 * 文件：`data/handoff/<sessionId>.json`
 * 字段：`{ injectedAt?: number, rolledFrom?: string, pending?: string }`
 *   - `pending` 是待注入的交接文本；注入完清除，只留 `injectedAt`
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** 文件名里不能有冒号 / 斜杠 */
export function safeFileName(sessionId) {
  return String(sessionId ?? 'xi-main').replace(/[^\w.-]+/g, '_');
}

export function createHandoffMarkers(options = {}) {
  const dir = String(options.dir ?? 'data/handoff');
  const now = options.now ?? Date.now;
  const log = options.logger ?? { warn: () => {}, debug: () => {} };

  const fileOf = (sessionId) => join(dir, `${safeFileName(sessionId)}.json`);

  /** @param {string} sessionId */
  async function read(sessionId) {
    try {
      const text = await readFile(fileOf(sessionId), 'utf8');
      const parsed = /** @type {any} */ (JSON.parse(text));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  /** @param {string} sessionId @param {Record<string, unknown>} value */
  async function write(sessionId, value) {
    try {
      await mkdir(dirname(fileOf(sessionId)), { recursive: true });
      await writeFile(fileOf(sessionId), JSON.stringify(value, null, 2), 'utf8');
      return true;
    } catch (error) {
      // 写不进去不能崩对话：下一轮重试即可
      log.warn(`交接标记写入失败（${sessionId}）：${String(error)}`);
      return false;
    }
  }

  return {
    read,
    write,

    /** 记下一条「等着第一次注入」的交接文本（换会话时调用） */
    async stage(sessionId, handoffText, rolledFrom) {
      const text = String(handoffText ?? '').trim();
      if (!text) return false;
      return write(sessionId, { pending: text, rolledFrom: String(rolledFrom ?? ''), stagedAt: now() });
    },

    /** 这一轮该不该注入（有 pending 且还没注过） */
    async pending(sessionId) {
      const state = await read(sessionId);
      return typeof state.pending === 'string' && state.pending.trim() ? state.pending : '';
    },

    /** 注入完：清掉 pending、记 injectedAt（只注一次） */
    async consume(sessionId) {
      const state = await read(sessionId);
      if (!state.pending) return false;
      return write(sessionId, {
        ...state,
        pending: '',
        injectedAt: now(),
      });
    },
  };
}