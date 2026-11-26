// @ts-check
/**
 * Y3 兜底：滚不动的时候，临时压一次（`ctx.compaction.compactNow`）
 *
 * 橘子 20261104 拍板 E1「有就用」：真到 80% 上下、又没能换会话（映射写不进 / 新会话建不出来），
 * 与其硬撞上下文上限让她这一轮失败，不如让宿主把老消息压一遍——她少记一些细节，
 * 但当场还能好好说话。
 *
 * 为什么默认不开：压缩会**覆盖掉一部分原话**（宿主用摘要节点顶替），这是有代价的动作；
 * 等切主前一晚按 6.8 清单一起开。
 */

export const DEFAULT_COMPACT_AT = 0.8;

/**
 * 压不压、压得怎么样。
 *
 * @param {{
 *   enabled?: boolean,
 *   at?: number,
 *   tokens?: number,
 *   contextWindow?: number,
 *   compaction?: { compactNow?: (agent: any, signal: any, commandId: string) => Promise<any> } | null,
 *   agent?: any,
 *   signal?: any,
 *   commandId: string,
 *   logger?: { info?: (msg: string) => void, warn?: (msg: string) => void, debug?: (msg: string) => void },
 * }} input
 * @returns {Promise<{done: boolean, reason: string, shadowedTokenCount?: number}>}
 */
export async function emergencyCompact(input) {
  const log = input.logger ?? {};
  if (input.enabled !== true) return { done: false, reason: '没开' };

  const window = Math.max(0, Number(input.contextWindow) || 0);
  const tokens = Math.max(0, Number(input.tokens) || 0);
  const at = Math.min(0.95, Math.max(0.5, Number(input.at) || DEFAULT_COMPACT_AT));
  // 量不到就不压：不知道离上限多远时压一次是赌博
  /* 20261125：这两条原来只走 debug，线上看不到；打开紧急压缩之后上下文仍不压时，
   * 就是靠这两行定位到底是「拿不到窗口」还是「没到点」。 */
  if (window <= 0) {
    log.info?.(`兜底压缩没做：拿不到上下文窗口（tokens=${tokens}）`);
    return { done: false, reason: '拿不到上下文窗口' };
  }
  const ratio = tokens / window;
  if (ratio < at) {
    log.info?.(`兜底压缩没做：只到 ${Math.round(ratio * 100)}%（tokens=${tokens} window=${window} at=${at}）`);
    return { done: false, reason: `只到 ${Math.round(ratio * 100)}%` };
  }

  const compactNow = input.compaction?.compactNow;
  if (typeof compactNow !== 'function') return { done: false, reason: '宿主没有 compactNow' };
  if (!input.agent) return { done: false, reason: '没有 agent' };

  try {
    const result = await compactNow.call(input.compaction, input.agent, input.signal, input.commandId);
    if (!result) {
      log.debug?.(`压缩：${Math.round(ratio * 100)}% 时宿主说没有可压的历史`);
      return { done: false, reason: '没有可压的历史' };
    }
    const shadowed = Number(result.shadowedTokenCount ?? 0) || 0;
    log.info?.(`上下文到了 ${Math.round(ratio * 100)}%，临时压缩了一次（压掉约 ${shadowed} token）`);
    return { done: true, reason: `到 ${Math.round(ratio * 100)}%`, shadowedTokenCount: shadowed };
  } catch (error) {
    // 压缩失败不能影响已经发出去的那轮：只记 warn，下一轮照常
    log.warn?.(`临时压缩失败（继续用当前会话）：${String(error)}`);
    return { done: false, reason: `压缩失败：${String(error)}` };
  }
}