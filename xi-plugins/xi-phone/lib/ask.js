// @ts-check
/**
 * 「遇到问题举手问橘子」—— 手机操作里的挂起问答
 * 照旧栈 `src/agent/ask.ts` 等价搬迁，**按人**挂起而不是按会话。
 *
 * 为什么换 key：旧栈一个私聊从头到尾是同一个 sessionId；新栈每条消息新建会话
 * （`private:<qq>:<时间戳>`），按会话挂起的话，橘子回一句落到新会话上就匹配不到。
 * 她只跟橘子一个人问，所以按 QQ 号挂起即可（同一时间只允许一个待答问题）。
 *
 * 回答由 xi-dialog 交给 `answer()`，作为工具结果返回，不再另起一轮对话。
 */

/**
 * @param {{send:(question:string, screenshot:Buffer|null)=>Promise<boolean>, timeoutMs:number, logger:{info:(m:string)=>void,warn:(m:string)=>void}}} options
 */
export function createAskService(options) {
  /** @type {Map<string, {timer:any, resolve:(v:string|null)=>void}>} */
  const pending = new Map();

  function finish(key, value) {
    const item = pending.get(key);
    if (!item) return false;
    pending.delete(key);
    clearTimeout(item.timer);
    item.resolve(value);
    return true;
  }

  return {
    /**
     * 这个 key 是不是还在等人回答
     * @param {string} key
     * @returns {boolean}
     */
    isWaiting(key) {
      return pending.has(key);
    },

    timeoutMs() {
      return options.timeoutMs;
    },

    /**
     * 发问题并等回答
     * @param {string} key
     * @param {string} question
     * @param {Buffer | null} [screenshot]
     * @returns {Promise<string | null>}
     */
    async ask(key, question, screenshot = null) {
      if (!key) {
        options.logger.warn('提问没有收件人（不是 QQ 私聊），这次不发');
        return null;
      }
      if (pending.has(key)) {
        options.logger.warn('上一次提问还没回答，这次不再重复发问');
        return null;
      }
      if (pending.size > 0 && !pending.has(key)) {
        options.logger.warn('已经有另一个待答问题，这次先不发');
        return null;
      }

      /** @type {Promise<string | null>} */
      const answer = new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(key);
          options.logger.info('提问超时，没等到回答');
          resolve(null);
        }, options.timeoutMs);
        timer.unref?.();

        pending.set(key, { timer, resolve });
      });

      const sent = await options.send(question, screenshot);
      if (!sent) {
        finish(key, null);
        return null;
      }

      options.logger.info(`提问已发出，等待回答（最多 ${Math.round(options.timeoutMs / 1000)}s）：${question}`);
      return answer;
    },

    /**
     * 放弃等待中的提问（他喊停 / 让关手机时用）
     * @param {string} key
     * @param {string} [reason]
     * @returns {boolean}
     */
    cancel(key, reason = '他让先停手') {
      if (!pending.has(key)) return false;
      finish(key, null);
      options.logger.info(`提问已取消（${reason}）`);
      return true;
    },

    /**
     * 把一条消息当作回答
     * @param {string} key
     * @param {string} text
     * @returns {boolean}
     */
    answer(key, text) {
      if (!pending.has(key)) return false;
      finish(key, text.trim());
      options.logger.info('收到提问的回答');
      return true;
    },
  };
}