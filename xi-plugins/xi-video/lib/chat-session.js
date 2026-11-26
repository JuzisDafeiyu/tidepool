// @ts-check
/**
 * 「这条会话是不是 QQ 那边」——只用来决定「看片结果要不要叫醒她」。
 *
 * 为什么要分：`video_understand` 在 QQ 私聊和 dsh UI 里都能用，
 * 但叫醒通道 `xiDialog.wakePrivate` 只开 QQ 那条（`private:<橘子>`）。
 * 在界面里交的片子，结果下一轮在界面里出现；要是照样叫醒，她会在 QQ 里说一句
 * 「你刚才那条看完了」——而他其实是在界面里看的，两边错位。
 *
 * 判据：dsh UI 的会话 id 一律 `session-…`（见 `xi-context/lib/scope.js`）；
 * QQ 那边是 `xi-main` / `private:<qq>` 这类，不以 `session-` 开头。
 *
 * @param {string} [sessionId]
 * @returns {boolean} 空 id 算「不知道」→ true（别因为判断不出来就不叫）
 */
export function isOwnerChatSession(sessionId) {
  const id = String(sessionId ?? '').trim();
  if (!id) return true;
  return !id.startsWith('session-');
}