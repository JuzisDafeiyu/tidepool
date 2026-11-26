// @ts-check
/**
 * 显存槽（GPU 独占锁）—— 生图和视频理解共用一个。
 *
 * 为什么要有：ComfyUI 和 VLM 抢同一张卡的时候，两边都不肯让，
 * 轻则慢十倍，重则 OOM 把她的图丢了。旧栈早有 `gpu-lock`，新栈原来各管各的。
 *
 * 口径：
 *   - **先到先得**，一次只有一个人拿着；
 *   - 排队有上限（默认 15 分钟），等不到就抛 `GPU_BUSY`，让调用方如实说「显卡正忙」；
 *   - 拿槽的人抛错也**一定释放**（finally），不然她下一次就永远排不上。
 */

export class GpuBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GpuBusyError';
    this.code = 'GPU_BUSY';
  }
}

/**
 * @param {{
 *   timeoutMs?: number,
 *   now?: () => number,
 *   logger?: { info?: (t: string) => void, warn?: (t: string) => void, debug?: (t: string) => void }
 * }} [options]
 */
export function createGpuLock(options = {}) {
  const timeoutMs = Math.max(1_000, Number(options.timeoutMs ?? 15 * 60_000));
  const now = options.now ?? Date.now;
  const logger = options.logger ?? {};
  /** @type {null | { owner: string, since: number }} */
  let holder = null;
  /** @type {Array<{ owner: string, resolve: (v: void) => void, reject: (e: Error) => void, timer: any }>} */
  const waiters = [];

  const releaseSlot = () => {
    const next = waiters.shift();
    if (!next) {
      holder = null;
      return;
    }
    holder = { owner: next.owner, since: now() };
    if (next.timer) clearTimeout(next.timer);
    next.resolve();
  };

  /**
   * 拿槽办事。`fn` 里 safe：无论抛错还是正常返回，槽都会还回去。
   * @template T
   * @param {string} owner 谁在用（`image` / `video` / …）
   * @param {() => Promise<T> | T} fn
   * @returns {Promise<T>}
   */
  async function withSlot(owner, fn) {
    const name = String(owner || 'unknown');
    if (holder) {
      logger.debug?.(`显存槽被 ${holder.owner} 占着，${name} 排队`);
    }
    await new Promise((resolve, reject) => {
      if (!holder) {
        holder = { owner: name, since: now() };
        resolve(undefined);
        return;
      }
      /** @type {any} */
      const timer = setTimeout(() => {
        const index = waiters.findIndex((item) => item.resolve === resolve);
        if (index >= 0) waiters.splice(index, 1);
        reject(new GpuBusyError(`显卡正忙（${holder?.owner ?? '别人'}在用），等了 ${Math.round(timeoutMs / 1000)} 秒还没轮上`));
      }, timeoutMs);
      // 不要 unref：不然进程里只剩这一个定时器时，超时永远不会触发（单测/一次性脚本会卡死）
      waiters.push({ owner: name, resolve, reject, timer });
    });

    try {
      return await fn();
    } finally {
      releaseSlot();
    }
  }

  return {
    withSlot,

    status() {
      return {
        busy: holder !== null,
        owner: holder?.owner ?? null,
        since: holder?.since ?? null,
        waiting: waiters.map((item) => item.owner),
        timeoutMs,
      };
    },

    /** 排障 / 自检用：清空（不会影响正在跑的那一个） */
    reset() {
      for (const item of waiters.splice(0, waiters.length)) {
        if (item.timer) clearTimeout(item.timer);
        item.reject(new GpuBusyError('显存槽重置'));
      }
      holder = null;
    },
  };
}