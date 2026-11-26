// @ts-check
/**
 * 出图失败留痕（20261105 橘子：22:02/22:04 两次 failed，`data/errors/` 里一条都没有）。
 *
 * 为什么单独一个文件：`xi-image` 的 onFailed 在 index.js 的闭包里，测试没法直接打；
 * 抽出来之后可以用假 observe 断言「真写了一条、带原因」。
 *
 * 规矩：**绝不抛、绝不 await**——留痕不能把出图主流程搞挂（xi-observe 的约定）。
 */

/** ComfyUI 那边常见的「扛不住」说法，统一成人话 */
const OOM_HINTS = [/out of memory/i, /CUDA/i, /VRAM/i, /显存/i, /allocation/i];

/**
 * @param {{
 *   getObserve?: () => { reportError?: (input: any) => void } | null,
 *   logger?: { info?: (m: string) => void, warn?: (m: string) => void },
 * }} options
 */
export function createFailureReporter(options = {}) {
  const log = options.logger ?? {};
  const getObserve = options.getObserve ?? (() => null);

  /**
   * 把失败的机器原因翻成人话（她自己回话时用得上，也方便他扫日志）。
   * @param {string} raw
   */
  const humanOf = (raw) => {
    const text = String(raw ?? '').trim();
    if (!text) return '原因不明';
    if (OOM_HINTS.some((re) => re.test(text))) return `显卡显存不够，先关掉别的再试（原始：${text.slice(0, 160)}）`;
    if (/workflow|模板|preset|node/i.test(text)) return `工作流/预设那边不对（原始：${text.slice(0, 160)}）`;
    if (/timeout|超时|等太久/i.test(text)) return `等太久没出图（原始：${text.slice(0, 160)}）`;
    return text.slice(0, 200);
  };

  /**
   * @param {any} job 出图任务（至少要有 jobId / preset / error）
   * @returns {string} 人话原因
   */
  const report = (job) => {
    const reason = humanOf(job?.error);
    try {
      const observe = getObserve();
      observe?.reportError?.({
        level: 'warn',
        component: 'xi-image',
        event: 'image-failed',
        message: `${String(job?.jobId ?? '').slice(0, 8)} 没画成：${reason}`,
        context: {
          jobId: job?.jobId,
          preset: job?.preset,
          width: job?.width,
          height: job?.height,
          seed: job?.seed,
          scene: String(job?.scene ?? '').slice(0, 80),
          error: String(job?.error ?? '').slice(0, 400),
        },
      });
    } catch (error) {
      log.warn?.(`出图失败没记进错误表（不影响主流程）：${String(error)}`);
    }
    return reason;
  };

  return { report, humanOf };
}