// @ts-check
/**
 * 「她自己说」的推送通道（出图推送 B 方案，20261105 橘子拍板）
 *
 * 背景：旧栈出图后发的是**写死的话**（「喏，画好了（640x640，seed …）」）——
 * 20261103 橘子明确否掉「系统替她说话」。所以推送拆成两半：
 *   1. 图**立刻**发出去（作品不用等她开口）；
 *   2. 话由她讲：往她私聊会话里**插一轮内部提示**，她说什么就发什么。
 *
 * 这份只管「插一轮、拿回复、发出去」，宿主 / 会话池都由调用方注入，方便离线验。
 *
 * 几条硬规矩：
 *   - **只插私聊主会话**（`private:<橘子>`），群里不插（会变成她自己在群里接话）；
 *   - **有轮次正在跑就不插**（`isBusy()` 为真时跳过，等她那轮完了下一轮自己看到结果）；
 *   - 她这轮**没说出话**就什么都不发（不拿模板补位）；
 *   - 任何异常只 warn，不影响已经发出去的图。
 */

/** 内部提示的标记：让她知道这段不是他说的 */
export const WAKE_MARK = '【内部提示】';

/**
 * 拼这一轮的内部提示。
 *
 * @param {string} hint 这次要她知道的事（例如「图已经发出去了」）
 * @param {{ extra?: string, allowTools?: boolean, maySpeak?: boolean }} [options]
 *   `allowTools`：这一轮是「接着做事」，不是「说一句就完」。看片结果出来时用——
 *   她可能想接着刷、想点赞、想记两句，不该被「不要调工具」拦住。
 *   `maySpeak`：这一轮她想说的话**会真的发出去**（看片叫醒那轮用，20261109 橘子拍板）。
 *   不给就是原来的意思——别特意说话。
 */
export function buildWakePrompt(hint, options = {}) {
  const body = String(hint ?? '').trim();
  const extra = String(options.extra ?? '').trim();
  const tail = options.allowTools === true
    ? [
        options.maySpeak === true
          ? '现在没人跟我说话：想说什么就直说（这句会发给他）；不想说就接着做我的事，别硬找话。'
          : '现在没人跟我说话：接着做我刚才的事就行（可以调工具），不想接着弄就停。',
        options.maySpeak === true ? '可以调工具；不用复述这段提示。' : '不用特意跟他说什么，也不用复述这段提示。',
      ]
    : [
        '现在没人跟我说话：这一轮只说一句我自己想说的话，短一点、像平时的我；不想说就什么都不用说。',
        '不要调工具，也不要复述这段提示。',
      ];
  return [
    `${WAKE_MARK}（这段不是他说的，是系统给我的状态说明）`,
    body,
    extra,
    '',
    ...tail,
  ]
    .filter((line) => line !== undefined)
    .join('\n')
    .trim();
}

/**
 * @param {{
 *   ownerQq?: number,
 *   acquire: (seed: string) => Promise<{ handle: any, sid?: string } | null>,
 *   followup: (handle: any, prompt: string) => Promise<void>,
 *   collectReply: (handle: any, sid: string) => Promise<string>,
 *   isBusy?: () => boolean,
 *   logger?: { info?: (m: string) => void, warn?: (m: string) => void, debug?: (m: string) => void },
 * }} options
 */
export function createPrivateWake(options) {
  const owner = Number(options.ownerQq) || 0;
  const log = options.logger ?? {};

  return {
    /** 能不能插这一轮（给调用方先问一句，免得起一轮空活） */
    available() {
      return owner > 0 && options.isBusy?.() !== true;
    },

    /**
     * 插一轮，拿她那句话**回来**（发不发、跟图拼不拼，由调用方决定）。
     *
     * 橘子 20261105 定：图和话**一起发一条**（`[文字, 图]`），不是先弹图再补话。
     * 所以这里不负责发，只负责「让她说一句」。
     *
     * @param {string} hint
     * @param {{ extra?: string }} [opts]
     * @returns {Promise<{ ok: boolean, text?: string, reason?: string, chars?: number }>}
     */
    async wake(hint, opts = {}) {
      if (owner <= 0) return { ok: false, reason: '没有他的 QQ 号' };
      if (options.isBusy?.()) return { ok: false, reason: '会话正忙，这轮不插' };

      const seed = `private:${owner}`;
      let conversation = null;
      try {
        conversation = await options.acquire(seed);
      } catch (error) {
        log.warn?.(`推送：开不了她的会话（跳过）：${String(error)}`);
        return { ok: false, reason: `开不了会话：${String(error)}` };
      }
      if (!conversation?.handle) return { ok: false, reason: '没拿到会话' };

      const sid = String(conversation.sid ?? seed);
      const prompt = buildWakePrompt(hint, opts);
      try {
        const replyPromise = options.collectReply(conversation.handle, sid);
        await options.followup(conversation.handle, prompt);
        const reply = String((await replyPromise) ?? '').trim();
        if (!reply) {
          log.debug?.('推送：这一轮她没说话');
          return { ok: false, reason: '她没说话' };
        }
        return { ok: true, text: reply, chars: reply.length };
      } catch (error) {
        // 图还是可以照发；她这句拿不到只记 warn，不外抛
        log.warn?.(`推送：这一轮失败了（图照发）：${String(error)}`);
        return { ok: false, reason: String(error) };
      }
    },
  };
}