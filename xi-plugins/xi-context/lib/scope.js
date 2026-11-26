// @ts-check
/**
 * 哪些会话算「橘子自己的私聊 / UI」。
 *
 * 只用于把她自己的独处摘要（`xi:self-recent`）注进对应会话；
 * 别人的 `private:<qq>` 不能看到她的独处时间线。
 */

/**
 * @param {string} sessionId
 * @param {number} ownerQq
 */
export function isOwnerPrivateSession(sessionId, ownerQq) {
  const id = String(sessionId ?? '');
  if (!id) return false;
  if (id === 'xi-main' || id.startsWith('xi-main:') || id.startsWith('xi-main-')) return true;
  if (id.startsWith('session-')) return true; // dsh UI 会话
  if (Number(ownerQq) > 0 && id === `private:${Number(ownerQq)}`) return true;
  return false;
}