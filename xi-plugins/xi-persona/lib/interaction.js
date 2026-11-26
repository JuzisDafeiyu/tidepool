// @ts-check
/**
 * 「这一条算不算他跟汐说话？」（20261105 21:23 橘子拍板：界面里聊天也算）
 *
 * 心情的基线（`lastInteractionAt`）原来只在 xi-dialog 的「QQ 私聊真回了一句」时推进，
 * 于是在 dsh 界面里聊，她那边心情一点都不动。现在改由 xi-persona 统一听
 * `session/event`，两个入口都覆盖，这里放判定，方便单测。
 *
 * 不算的三种：
 *   - 群聊（可能是群友在说话，不是他）
 *   - `self:` 她自己的时间（独处时自己跟自己，不该当互动）
 *   - 子 agent 会话（那是干活的手，不是他）
 *
 * @param {string} sessionId 会话 id
 * @param {string} eventType 事件类型
 * @param {{ origin?: string }} [meta] 会话元数据
 * @returns {boolean}
 */
export function isOwnerTalking(sessionId, eventType, meta = {}) {
  if (eventType !== 'user/message') return false;
  const id = String(sessionId ?? '');
  if (/^(group:|xi-group-|self:)/.test(id)) return false;
  if (meta?.origin === 'subagent') return false;
  return true;
}