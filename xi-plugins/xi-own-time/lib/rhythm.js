// @ts-check
/**
 * 「她自己的时间」的节奏判断（纯函数，不碰宿主 / 模型）
 *
 * 这一层是从 `index.js` 里拆出来的，只回答三件事：
 *   1. 这一轮说完，她是不是要收工（`wantsFinish`）；
 *   2. 这一会儿该不该开 / 接着 / 醒（`decideTick`）；
 *   3. 两段之间歇了多久、能回多少活力（`restMinutesBetween`）。
 *
 * 拆出来的原因：原先把「收工」「退避」「挂起恢复」「睡醒」写死在 tick 的 if 里，
 * 离线只能测到状态机，测不到「她说完‘算了’到底停没停」。现在这些判断可以直接单测。
 */

/** 两段之间最多按 24 小时算休息（再长也只回满，不累积） */
const MAX_REST_MINUTES = 24 * 60;

/**
 * 她明确说“收工”的短句。
 *
 * 只认**整句**、且不超过 8 个字：避免“算了，我换个事”被当成收工。
 * 长的表达由她自己调 `finish_my_time`，不靠猜。
 *
 * @param {unknown} text
 */
export function wantsFinish(text) {
  const raw = String(text ?? '')
    .replace(/\s+/g, '')
    .replace(/[。！!…，,、~～]+$/g, '');
  if (!raw || raw.length > 8) return false;
  return /^(算了|收工|不玩了|就到这(儿)?|撤了|下了|886)$/.test(raw);
}

/**
 * 从上一段收工到现在，歇了多少分钟。
 * @param {number} finishedAt
 * @param {number} now
 */
export function restMinutesBetween(finishedAt, now) {
  const from = Number(finishedAt) || 0;
  const to = Number(now) || 0;
  if (!from || to <= from) return 0;
  return Math.min(MAX_REST_MINUTES, Math.round((to - from) / 60_000));
}

/**
 * 段内两轮之间歇多久：3 / 6 / 12 / 24 / 48 / 60…
 *
 * 不是固定 3 分钟一拍：越往后越慢；失败时按连续失败次数退避。
 *
 * @param {{base?: number, max?: number, rounds?: number, failStreak?: number, failed?: boolean}} [input]
 */
export function roundGapMinutes(input = {}) {
  const base = Math.max(1, Number(input.base) || 3);
  const max = Math.max(base, Number(input.max) || 60);
  const steps = input.failed
    ? Math.max(1, Number(input.failStreak) || 1)
    : Math.max(1, Number(input.rounds) || 1);
  return Math.min(max, base * 2 ** Math.max(0, steps - 1));
}

/**
 * 这一会儿该做什么。
 *
 * 返回 `action`：
 *   - `continue`：正在一段里，交给 nextRoundAt 决定下一轮；
 *   - `resume`：他插话后挂起，现在他又空闲了，自动放行；
 *   - `start`：可以开新的一段（含 stopped / finished / idle）；
 *   - `wake`：睡到点了，自己醒；
 *   - `none`：不动。
 *
 * 约束：
 *   - 免打扰 / 人格睡着 → 不主动开；
 *   - paused / stopped 也要能回来：paused 等他空闲满 idle；stopped 等 idle + 休息；
 *   - finished 必须等 restUntil，不再“收工 2 分钟又开一段”；
 *   - sleeping 只按 sleepUntil 自己醒（他叫醒走 service.wake，不经过这里）。
 *
 * @param {{
 *   enabled: boolean,
 *   stateName: string,
 *   now: number,
 *   lastContactAt: number,
 *   idleMinutes: number,
 *   restUntil?: number,
 *   sleepUntil?: number,
 *   quiet?: boolean,
 *   personaSleeping?: boolean,
 * }} input
 */
export function decideTick(input) {
  const now = Number(input.now) || 0;
  const idleMs = Math.max(1, Number(input.idleMinutes) || 1) * 60_000;
  const stateName = String(input.stateName ?? 'idle');

  if (!input.enabled) return { action: 'none', reason: '开关没开' };

  if (stateName === 'running' || stateName === 'quiet') return { action: 'continue' };

  if (stateName === 'sleeping' || stateName === 'nap') {
    const wakeAt = Number(input.sleepUntil) || 0;
    if (wakeAt > 0 && now >= wakeAt) return { action: 'wake', reason: '睡到点了' };
    return { action: 'none', reason: '还在睡' };
  }

  if (input.quiet || input.personaSleeping) return { action: 'none', reason: '免打扰 / 她睡了' };

  const idleFor = now - (Number(input.lastContactAt) || 0);

  if (stateName === 'paused') {
    if (idleFor >= idleMs) return { action: 'resume', reason: '他空闲了，自动放行' };
    return { action: 'none', reason: '他刚说完话，先挂着' };
  }

  if (idleFor < idleMs) return { action: 'none', reason: '他刚说过话' };
  if (Number(input.restUntil) > now) return { action: 'none', reason: '刚收工，再歇一会儿' };

  if (stateName === 'stopped' || stateName === 'finished' || stateName === 'idle') {
    return { action: 'start', reason: stateName === 'stopped' ? '他让停之后又空闲了' : '歇够了' };
  }

  return { action: 'none', reason: `不认识的状态：${stateName}` };
}