// @ts-check
/**
 * 读「这一轮」的会话上下文（`xiTurn`）。
 *
 * 为什么要有这个文件：`xi-dialog` 用 `ctx.provide('xiTurn', …)` 把本轮上下文发出来，
 * 但**同进程里别的插件用 `ctx.get('xiTurn', false)` 拿不到**（20261104 实测：`pc_*` 全回
 * 「现在没法动电脑」；加进 `inject` 也没让装配顺序变成等待，照样 undefined）。
 *
 * 于是留一条兜底通道：`xi-dialog` 在 provide 的同时把同一个对象挂到
 * `globalThis[Symbol.for('xi.turn')]`，这里先试正规通道、再试兜底通道。
 * 两条都拿不到 → 返回 null（工具层据此说「现在没法做」，不猜）。
 */

const KEY = Symbol.for('xi.turn');

/**
 * @param {(name: string, optional?: boolean) => any} [get] 插件的 `ctx.get`
 * @returns {null | {sessionId: string, speakerQq: number, isGroup: boolean, groupId?: number, userText: string, images?: string[], at: number}}
 */
export function currentTurn(get) {
  try {
    const viaCtx = get?.('xiTurn', false);
    const turn = viaCtx?.get?.();
    if (turn) return turn;
  } catch {
    /* 插件没 inject 会抛，走兜底 */
  }
  try {
    const turn = /** @type {any} */ (globalThis)[KEY]?.get?.();
    return turn ?? null;
  } catch {
    return null;
  }
}

/**
 * 兜底通道的另一半：`xi-dialog` 装配好 turns 之后调它登记。
 * @param {{get:()=>any}} turns
 */
export function publishTurn(turns) {
  try {
    /** @type {any} */ (globalThis)[KEY] = turns;
  } catch {
    /* 挂不上就算了，正规通道还能用 */
  }
}