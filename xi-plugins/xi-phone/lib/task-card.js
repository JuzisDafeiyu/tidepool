// @ts-check
/**
 * 任务卡：他派的活，跨轮、跨重启都记着
 * 照旧栈 `src/phone/task-card.ts` 等价搬迁。
 *
 * 只存三件事：他的原话（目标）、已经做到哪一步、有没有办完。
 * 不排期、不算 KPI、不催她——只在她自己看上下文时摆一条事实。
 */
import { join } from 'node:path';
import { readJsonFile, writeJsonAtomic } from './util.js';

const STALE_MS = 24 * 60 * 60 * 1_000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_STEPS = 12;
const MAX_GOAL_CHARS = 200;

/**
 * @param {string} dataDir
 */
export function createTaskCards(dataDir) {
  const file = join(dataDir, 'task-card.json');
  /** @type {{at:number, data:Record<string, any>} | null} */
  let cache = null;
  let writing = Promise.resolve();

  async function load() {
    if (cache && Date.now() - cache.at < 5_000) return cache.data;

    const parsed = /** @type {Record<string, any> | null} */ (await readJsonFile(file));
    const now = Date.now();
    /** @type {Record<string, any>} */
    const data = {};
    for (const [key, card] of Object.entries(parsed ?? {})) {
      if (!card || typeof card.goal !== 'string') continue;
      if (now - (card.updatedAt ?? 0) > KEEP_MS) continue;
      data[key] = {
        sessionId: key,
        goal: card.goal,
        startedAt: Number(card.startedAt ?? now),
        updatedAt: Number(card.updatedAt ?? now),
        done: Boolean(card.done),
        steps: Array.isArray(card.steps)
          ? card.steps.filter((/** @type {unknown} */ s) => typeof s === 'string').slice(-MAX_STEPS)
          : [],
      };
    }
    cache = { at: now, data };
    return data;
  }

  function persist(data) {
    cache = { at: Date.now(), data };
    writing = writing.then(async () => {
      try {
        await writeJsonAtomic(file, data);
      } catch {
        // 记不住不影响这一轮
      }
    });
    return writing;
  }

  return {
    /**
     * 他派活了：登记目标（同一会话 10 分钟内再派一次视为补充要求）
     * @param {string} sessionId
     * @param {string} goal
     * @param {number} [at]
     */
    async startTask(sessionId, goal, at = Date.now()) {
      const text = goal.replace(/\s+/g, ' ').trim().slice(0, MAX_GOAL_CHARS);
      if (!text) return;

      const data = await load();
      const card = data[sessionId];

      if (card && !card.done && at - card.updatedAt < 10 * 60 * 1_000) {
        if (!card.goal.includes(text)) card.goal = `${card.goal}；${text}`.slice(0, MAX_GOAL_CHARS * 2);
        card.updatedAt = at;
      } else {
        data[sessionId] = {
          sessionId,
          goal: text,
          startedAt: at,
          updatedAt: at,
          done: false,
          steps: [],
        };
      }

      await persist(data);
    },

    /**
     * 这一步做完了（没有未完成的卡就不记）
     * @param {string} sessionId
     * @param {string} step
     * @param {number} [at]
     */
    async noteStep(sessionId, step, at = Date.now()) {
      const text = step.replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!text) return;

      const data = await load();
      const card = data[sessionId];
      if (!card || card.done) return;

      if (card.steps.at(-1) !== text) card.steps.push(text);
      if (card.steps.length > MAX_STEPS) card.steps.splice(0, card.steps.length - MAX_STEPS);
      card.updatedAt = at;

      await persist(data);
    },

    /**
     * 收工：这张卡办完了
     * @param {string} sessionId
     * @param {number} [at]
     */
    async finishTask(sessionId, at = Date.now()) {
      const data = await load();
      const card = data[sessionId];
      if (!card || card.done) return;

      card.done = true;
      card.updatedAt = at;
      await persist(data);
    },

    /**
     * 未完成任务卡的一句话（没有 / 已办完 / 太旧 → 空串）
     * @param {string} sessionId
     * @param {number} [at]
     * @returns {Promise<string>}
     */
    async brief(sessionId, at = Date.now()) {
      const data = await load();
      const card = data[sessionId];
      if (!card || card.done) return '';
      if (at - card.updatedAt > STALE_MS) return '';

      const minutes = Math.max(1, Math.round((at - card.startedAt) / 60_000));
      const steps = card.steps.slice(-5);

      return [
        '【他派给你的活】（还没办完）',
        `- 他的原话：${card.goal}`,
        `- 从 ${minutes} 分钟前开始${steps.length > 0 ? `；已经做了：${steps.join(' → ')}` : ''}`,
        '- 办完就跟他说结果、然后放下；中途他插话，这件事也别忘。',
      ].join('\n');
    },
  };
}