// @ts-check
/**
 * 画图工具的使用说明（V4）：旧栈 `IMAGE_TOOL_PROMPT_HINT` 等价搬回来。
 *
 * 为什么走 `systemPrompt.context` 而不是 `section`：
 * 新栈的人格段注册时带 `complete: true`，宿主 assemble 时**只保留那一个 section**
 * （见 dsh-system-prompt 的 `assemble()`：`sections: [completeSection]`），
 * 但 `contexts` 不受影响。所以「工具用法」这类附加说明只能挂成 context——
 * `xi-pc` 的电脑操控说明也是这么挂的（order 506）。
 *
 * 顺序放在 506 后面：电脑说明在前，画图在后，读起来是「能干什么」的顺延。
 */

import { IMAGE_TOOL_PROMPT_HINT } from './tools-hint.js';
import { isMineAgent } from '../../xi-shared/mine.js';

export const IMAGE_HINT_ORDER = 507;

/**
 * 挂上画图说明；`systemPrompt` 没有 / 宿主抛错时返回一个空函数，不打断图片域装配。
 *
 * @param {{ context?: (input: any) => any } | null | undefined} systemPrompt
 * @param {{ warn?: (msg: string) => void, info?: (msg: string) => void }} [log]
 * @returns {() => void} 卸载函数
 */
export function registerImageHint(systemPrompt, log) {
  try {
    const dispose = systemPrompt?.context?.({
      name: 'xi:image-hint',
      order: IMAGE_HINT_ORDER,
      required: false,
      // 20261125：只给汐自己看——子智能体（standard preset）拿到空串，段会被组装丢掉。
      text: (context) => (isMineAgent(context) ? IMAGE_TOOL_PROMPT_HINT : ''),
    });
    if (typeof dispose === 'function') return dispose;
    log?.info?.('画图提示词已注册（宿主没给卸载函数，忽略）');
    return () => {};
  } catch (error) {
    log?.warn?.(`画图提示词注册失败（她不缺工具，只是少一段用法说明）：${String(error)}`);
    return () => {};
  }
}