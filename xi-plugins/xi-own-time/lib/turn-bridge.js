// @ts-check
/**
 * 「她自己待着」时的这一轮上下文（Y8）
 *
 * 为什么要有它：`pc_*` 一类的工具靠 `xiTurn` 判断「现在这一轮是谁在说话」。
 * 旧栈的空闲活动是同一个进程里跑的，工具能用；新栈 `self:` 轮次从来没设过 `xiTurn`，
 * 结果她在自己时间里连「看一眼屏幕」都做不了，只会回「现在没法动电脑」。
 *
 * 这里给的是**最小的一份**上下文：
 *   - `speakerQq: 0` —— 没有「谁在说话」，不是他在吩咐她；
 *   - `isGroup: false`；
 *   - `userText` 是一句固定的说明，**不是他的原话**。
 *
 * 刻意不写成「他刚刚说了什么」：画图 / 表情包这类工具的门槛是「他明确让我做」，
 * 独处时她可以自己决定要不要看屏幕，但不能因此以为他刚叫她画图。
 */

export const SELF_TURN_TEXT = '（她自己待着，没人跟她说话）';

/**
 * 这一轮自己待着的上下文。
 * @param {string} sessionId
 */
export function selfTurnOf(sessionId) {
  return {
    sessionId: String(sessionId ?? ''),
    speakerQq: 0,
    isGroup: false,
    userText: SELF_TURN_TEXT,
  };
}

/**
 * 开一轮自己待着的上下文；拿不到服务就静默跳过（工具会照旧回「现在没法做」）。
 * @param {{ set?: (input: any) => any } | null | undefined} turns
 * @param {string} sessionId
 */
export function beginSelfTurn(turns, sessionId) {
  if (typeof turns?.set !== 'function') return false;
  try {
    turns.set(selfTurnOf(sessionId));
    return true;
  } catch {
    return false;
  }
}

/**
 * 收这一轮。
 *
 * **只在还是我们这条会话时才清**：他中途插一句话，`xi-dialog` 会把全局的 `xiTurn` 换成他那条；
 * 这时候我们这轮结束去 `clear()`，会把**他那轮**的上下文一起擦掉，他的工具就看不到「谁在说话」了。
 *
 * @param {{ get?: () => any, clear?: () => void } | null | undefined} turns
 * @param {string} sessionId
 */
export function endSelfTurn(turns, sessionId) {
  try {
    const current = turns?.get?.();
    const id = String(sessionId ?? '');
    if (!current || String(current.sessionId ?? '') !== id) return false;
    /*
     * 20261125：独处可以用共用会话（`selfSessionId`）——那时他的轮次和我们这轮的 sessionId
     * 一模一样，光比 id 会把他刚设的 `xiTurn` 擦掉。我们自己设的那份特征很明确：
     * `speakerQq: 0`（没有谁在说话）。不是这种就说明已经被他接管了，别动。
     */
    if (Number(current.speakerQq ?? -1) !== 0) return false;
    turns?.clear?.();
    return true;
  } catch {
    return false;
  }
}