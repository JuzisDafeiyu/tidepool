// @ts-check
/**
 * 「收工」这道门（20261105 修）
 *
 * 现象：他插话时 `xi-own-time` 会把 `activeSegment` 关掉（「在飞的那一轮也不许再发消息」，
 * 这个方向是对的——插话之后不该再从自己的时间里往外发 QQ）。但她那一轮还在飞，
 * 这时她调 `finish_my_time` 被一句「这不是你自己待着的时候」挡回来，她就以为这轮不是自己的时间，
 * 转头当对话去回话——对着没人。
 *
 * 判断改成「**这一轮本身是不是 self 轮**」：是 self 轮就允许收工。收工是幂等、无害的动作，
 * 不往外发消息。
 *
 * 20261118 补：`message_him` / `share` 上的 activeSegment 闸门也拆了——橘子当天原话
 * 「想发就发，不管什么情况」，想说话不该被「哪一轮」卡住。现在这个标记只用来判断段内/段外。
 *
 * 20261125 补：独处轮次现在可以开在**和主对话同一条会话**上（`selfSessionId`），
 * 那时 `sessionId` 不再以 `self:` 开头，所以再补一条「状态机还在她自己的时间里」的判据。
 *
 * @param {{ activeSegment?: boolean, sessionId?: string, ownStateActive?: boolean }} input
 */
export function canFinishOwnTime(input) {
  if (input?.activeSegment === true) return true;
  if (input?.ownStateActive === true) return true;
  return /^self:/.test(String(input?.sessionId ?? ''));
}