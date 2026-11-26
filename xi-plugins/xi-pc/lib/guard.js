// @ts-check
/**
 * 安全闸门（等价搬自旧栈 `src/pc/guard.ts`）
 *
 * 三道硬约束，全部在代码里做，不依赖提示词：
 *   - 总开关（插件配置 `enabled`，旧 `.env` 键 PC_CONTROL_ENABLED）
 *   - 熔断文件（data/PC_STOP 存在即全部拒绝）
 *   - 会话停止标记（说了「停」之后，本次不再动；和手机共用同一个标记）
 * 外加每分钟动作数上限，防止模型陷进循环烧钱。
 */
import fs from 'node:fs';

const DEFAULT_RATE_WINDOW_MS = 60_000;

export class PcGuard {
  /**
   * @param {{cfg:any, logger:any, phone?:any}} options
   */
  constructor(options) {
    this.cfg = options.cfg;
    this.logger = options.logger;
    /** 手机服务（可选）：共用「他喊停」的会话标记 */
    this.phone = options.phone ?? null;

    this.rateWindowMs =
      Number.isFinite(options.cfg.rateWindowSec) && options.cfg.rateWindowSec > 0
        ? Math.round(options.cfg.rateWindowSec * 1_000)
        : DEFAULT_RATE_WINDOW_MS;
    /** @type {number[]} */
    this.hits = [];
    /** @type {Set<string>} 手机插件没装时也不至于「停不下来」 */
    this.stopped = new Set();
    this.warnedStopFile = false;
  }

  /**
   * 每次工具调用前检查；返回拒绝原因，null 表示放行
   * @param {string} sessionId
   * @returns {string|null}
   */
  check(sessionId) {
    if (this.cfg.enabled !== true) {
      return '电脑操控没开（插件配置里 enabled=true 才允许动电脑）。';
    }

    if (fs.existsSync(this.cfg.stopFile)) {
      if (!this.warnedStopFile) {
        this.warnedStopFile = true;
        this.logger?.warn?.(`熔断文件存在（${this.cfg.stopFile}），所有电脑动作已暂停`);
      }
      return '熔断开关开着（data/PC_STOP 存在），我现在不能动电脑。';
    }

    if (this.stopped.has(sessionId) || this.phone?.playSession?.isPhoneStopped?.(sessionId)) {
      return '你刚让我停下，这一轮不再操作电脑了。';
    }

    return null;
  }

  /**
   * 记一次动作并检查频率；超限返回 false
   * @param {string} sessionId
   * @param {string} action
   */
  takeAction(sessionId, action) {
    const now = Date.now();
    this.hits = this.hits.filter((at) => now - at < this.rateWindowMs);
    if (this.hits.length >= this.cfg.actionRateLimit) {
      const seconds = Math.round(this.rateWindowMs / 1_000);
      this.logger?.warn?.(
        `电脑动作超过频率上限（${seconds} 秒内 ${this.cfg.actionRateLimit} 次），已拒绝：${action}`,
      );
      return false;
    }
    this.hits.push(now);
    return true;
  }

  /** 橘子喊停：写进会话级标记，手机和电脑一起停 */
  stop(sessionId) {
    this.stopped.add(sessionId);
    try {
      this.phone?.playSession?.markPhoneStopped?.(sessionId);
    } catch {
      // 手机服务没接上也不影响电脑这边停
    }
  }
}