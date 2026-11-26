// @ts-check
/**
 * 滚动会话的纯判断（B 方案 Phase 2 的地基）
 *
 * 只回答两件事：
 *   1. 现在该不该换一条主会话（token 到阈值 / 太旧了）；
 *   2. 换的话叫什么 id（按月：`xi-main:2026-11`）。
 *
 * 不碰宿主、不创建会话；真正切入口由 Phase 2 接。
 * 原则：**不等到满**再切；切在轮次边界，失败就保留旧会话。
 */

const DAY = 86_400_000;

/** 去掉已有的 `:YYYY-MM` 尾巴，避免 `xi-main:2026-10:2026-11` */
export function baseSessionId(id = 'xi-main') {
  return String(id ?? '')
    .trim()
    .replace(/:\d{4}-\d{2}$/, '') || 'xi-main';
}

/**
 * 按月的新会话 id：`xi-main:2026-11`。
 * @param {string} [id]
 * @param {Date|number} [at]
 */
export function monthSessionId(id = 'xi-main', at = new Date()) {
  const d = new Date(at);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${baseSessionId(id)}:${y}-${m}`;
}

/**
 * 该不该滚动。
 *
 * @param {{
 *   now?: number,
 *   createdAt?: number,
 *   tokens?: number,
 *   contextWindow?: number,
 *   threshold?: number,
 *   maxAgeDays?: number,
 *   monthBoundary?: boolean,
 * }} input
 * @returns {{roll: boolean, reason: string}}
 */
export function shouldRollover(input = {}) {
  const now = Number(input.now) || Date.now();
  const tokens = Math.max(0, Number(input.tokens) || 0);
  const window = Math.max(0, Number(input.contextWindow) || 0);
  const threshold = Math.min(0.95, Math.max(0.1, Number(input.threshold) || 0.6));
  const maxAgeDays = Math.max(0, Number(input.maxAgeDays) || 0);
  const createdAt = Math.max(0, Number(input.createdAt) || 0);

  if (window > 0 && tokens > 0 && tokens / window >= threshold) {
    return { roll: true, reason: `上下文到 ${Math.round((tokens / window) * 100)}%` };
  }
  if (maxAgeDays > 0 && createdAt > 0 && now - createdAt >= maxAgeDays * DAY) {
    return { roll: true, reason: `这一段已经 ${maxAgeDays} 天了` };
  }
  // 橘子 20261104 定：每月一号也换一条（顺带按自然月归档）
  if (input.monthBoundary === true && createdAt > 0) {
    const was = new Date(createdAt);
    const is = new Date(now);
    if (was.getFullYear() !== is.getFullYear() || was.getMonth() !== is.getMonth()) {
      return { roll: true, reason: '跨月了' };
    }
  }
  return { roll: false, reason: '' };
}