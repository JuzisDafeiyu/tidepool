// @ts-check
/**
 * 桌宠互动写记忆（照旧栈 `src/live2d/record.ts`，v20261105 修了一个 bug）。
 *
 * 规矩不变：
 *   1. 每次戳只加内存计数，静默 `idleMin` 分钟才收尾写一条——`saveMemory` 是读-改-写，
 *      一天覆盖几十次会攒一堆垃圾版本，还容易跟后台提取撞；
 *   2. 同一天同 key 覆盖（`桌宠·YYYY-MM-DD`）：点 100 次也只有一条；
 *   3. **只写程度不写次数**：次数在内存里，重启就清零，写「三十几次」反而不可信；
 *   4. 写 `memories` 不写 `messages`：戳她不是说话，进 `messages` 会污染摘要与历史。
 *
 * **修的那个 bug（旧 `flush()`）**：写库失败时把计数还回去了，可那一次的 `setTimeout`
 * 已经被消费、`timer` 也置空了，没人再排一个——注释写的「下次静默再试」根本不成立，
 * 他戳完就停手又赶上写失败，这一波就永久丢了。现在失败会**重新排一次定时器**。
 */

/** 「这一波」算多大程度（只写程度） */
function describeWave(count) {
  if (count >= 15) return { content: '他在桌面上那个窗口里戳了我好久，我后来烦得不行', importance: 2 };
  if (count >= 5) return { content: '他在桌面上那个窗口里一直戳我，我有点烦', importance: 1 };
  return { content: '他在桌面上那个窗口里戳了我几下', importance: 1 };
}

/** 记忆 key 按天固定：唯一索引才能把一天的多波合成一条 */
function dayKey(now) {
  const date = new Date(now);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `桌宠·${date.getFullYear()}-${month}-${day}`;
}

export class PetRecord {
  /**
   * @param {{
   *   saveMemory?: (payload: any) => Promise<any>,
   *   logger?: { info?: (t: string) => void, warn?: (t: string) => void },
   *   idleMin?: number,
   *   now?: () => number,
   *   autoSchedule?: boolean,
   * }} [options]
   */
  constructor(options = {}) {
    this.saveMemory = options.saveMemory ?? null;
    this.logger = options.logger ?? {};
    /** 静默多久才收尾（分钟） */
    this.idleMs = Math.max(1, options.idleMin ?? 5) * 60_000;
    this.now = options.now ?? Date.now;
    this.autoSchedule = options.autoSchedule !== false;

    /** 这一波戳了几下（只在内存） */
    this.count = 0;
    /** @type {any} */
    this.timer = null;
    /** 正在写库：挡住重入 */
    this.flushing = false;
  }

  /** 又戳了一下：只加计数、重置静默定时器，**不写库** */
  note() {
    this.count += 1;
    if (!this.autoSchedule) return;
    this.schedule();
  }

  /** 排（或重排）静默定时器。**写失败之后也要靠它续上**。 */
  schedule() {
    if (!this.autoSchedule) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.idleMs);
    this.timer.unref?.();
  }

  /**
   * 收尾写一条（定时器到点自动调；自检里手动调）。
   *
   * 写失败就把这一波的计数还回去，并**重新排定时器**——不静默吞掉，也不会永远丢。
   */
  async flush() {
    if (this.flushing || this.count <= 0) return;
    if (!this.saveMemory) {
      // 记忆服务没接上：计数留着，等下一次 note() 再试
      return;
    }
    const count = this.count;
    this.count = 0;
    this.flushing = true;
    const { content, importance } = describeWave(count);
    const key = dayKey(this.now());

    try {
      await this.saveMemory({ key, content, type: 'event', importance, tags: ['桌宠', '互动'] });
      this.logger.info?.(`桌宠互动写记忆：${key}（这一波 ${count} 下，importance ${importance}）`);
    } catch (error) {
      this.count += count;
      this.logger.warn?.(`桌宠互动写记忆失败（一会儿再试）：${String(error)}`);
      // ← 旧实现缺的就是这一句：没有它，「下次再试」永远不会发生
      this.schedule();
    } finally {
      this.flushing = false;
    }
  }

  /** 退出时清定时器（退出路径要快，这一波留给下次启动） */
  close() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  status() {
    return { count: this.count, flushing: this.flushing, hasTimer: Boolean(this.timer) };
  }
}