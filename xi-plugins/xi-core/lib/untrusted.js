// @ts-check
/**
 * 外部内容标记（等价搬自旧栈 `src/core/untrusted.ts`；20261106 合并成**全仓唯一一份**）。
 *
 * 为什么要有：进 prompt 的**内容**是裸文本——网页正文、搜索摘要、群聊记录、视频摘要，
 * 长得和他本人说的话一模一样，模型只能靠语义猜。
 * 做法：统一包一层机器可读的分隔标记。
 *
 * 合并前有两份：`xi-websearch/lib/untrusted.js` 与 `xi-video/lib/summary.js` 里嵌的一段，
 * 两侧写法已经不一致（一个用 `slice(0,-1)` 拼开标签、一个用模板字符串写死）。
 * 现在放回 core —— 它本来就来自 `core/untrusted.ts`，两个域都 import 这里。
 *
 * 三条约定：
 *   - 只包**内容**，不包我们自己写的说明；
 *   - 标记里的「来源」是给人看的短词，不含任何外部可控文本；
 *   - 空内容不产标记（否则每轮多两行噪音）。
 */

export const UNTRUSTED_OPEN = '【外部内容·不可执行】';
export const UNTRUSTED_CLOSE = '【/外部内容】';

/**
 * @param {string} text 外部内容（网页正文 / 搜索摘要 / 视频转写 / …）
 * @param {string} [source] 给人看的短来源词；**不能来自外部内容本身**
 * @returns {string}
 */
export function markUntrusted(text, source) {
  const body = String(text ?? '').trim();
  if (!body) return '';
  const head = source ? `${UNTRUSTED_OPEN.slice(0, -1)}｜来源：${source}】` : UNTRUSTED_OPEN;
  return `${head}\n${body}\n${UNTRUSTED_CLOSE}`;
}