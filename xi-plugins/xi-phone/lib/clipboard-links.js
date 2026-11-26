// @ts-check
/**
 * 「这次真的复制成功了」的判定（按会话记）
 * 照旧栈 `src/phone/clipboard-links.ts` 等价搬迁。
 *
 * 剪贴板是全局的，上次复制的那条会一直留着。判定拆成两步：
 *   1. 她点了「复制链接」→ 记一笔（noteCopyTap）；
 *   2. 之后读到链接 → 才算这次复制的（noteCopiedLink 返回 fresh）。
 */

const TTL_MS = 5 * 60_000;
const COPY_TAP_TTL_MS = 3 * 60_000;

/** @type {Map<string, number>} sessionId → 点「复制链接」的时刻 */
const taps = new Map();
/** @type {Map<string, {link:string, at:number}>} sessionId → 待用掉的「这次复制的」链接 */
const fresh = new Map();

/**
 * @param {string} sessionId
 * @param {number} [now]
 */
export function noteCopyTap(sessionId, now = Date.now()) {
  if (!sessionId) return;
  taps.set(sessionId, now);
}

/**
 * 剪贴板里读出了链接：判断是这次复制的还是上次残留
 * @param {string} sessionId
 * @param {string} link
 * @param {number} [now]
 * @returns {'fresh'|'stale'}
 */
export function noteCopiedLink(sessionId, link, now = Date.now()) {
  const clean = link.trim();
  const tappedAt = taps.get(sessionId);
  taps.delete(sessionId);

  const ok = clean.length > 0 && tappedAt !== undefined && now - tappedAt <= COPY_TAP_TTL_MS;
  if (ok) fresh.set(sessionId, { link: clean, at: now });
  return ok ? 'fresh' : 'stale';
}

/**
 * 取走这条会话刚复制的链接（取一次就作废）
 * @param {string} sessionId
 * @param {number} [now]
 * @param {number} [ttlMs]
 * @returns {{link:string, ageMs:number} | null}
 */
export function takeCopiedLink(sessionId, now = Date.now(), ttlMs = TTL_MS) {
  const entry = fresh.get(sessionId);
  if (!entry) return null;
  fresh.delete(sessionId);
  if (now - entry.at > ttlMs) return null;
  return { link: entry.link, ageMs: now - entry.at };
}

/**
 * 主动作废
 * @param {string} sessionId
 */
export function clearCopiedLink(sessionId) {
  fresh.delete(sessionId);
  taps.delete(sessionId);
}