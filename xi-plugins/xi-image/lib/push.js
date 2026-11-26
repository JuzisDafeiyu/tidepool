// @ts-check
/**
 * 出图推送（B 方案，橘子 20261105 拍板）：**图和话一起发一条**。
 *
 * 和旧栈的区别：旧栈发的是写死的话（「喏，画好了…」），20261103 橘子明确否掉「系统替她说话」。
 * 现在：图出来 → 先让她说一句（`xiDialog.wakePrivate`）→ 一条消息里 `[文字, 图]`。
 * 她这轮没说话 / 叫不醒：**只发图**，绝不拿模板补位。
 *
 * 群里发起的出图：只发图（她不在群里插话；群里本来 `groupEnabled` 默认关）。
 * 失败：同样让她说一句（「这张没画成…」），说不出就不发。
 */

/**
 * @param {{
 *   onebot?: { sendPrivateMsg?: (qq: number, segs: any[]) => Promise<any>, sendGroupMsg?: (gid: number, segs: any[]) => Promise<any> } | null,
 *   ownerQq?: number,
 *   wake?: { available?: () => boolean, wake?: (hint: string) => Promise<{ ok: boolean, text?: string }> } | null,
 *   readFile?: (file: string) => Promise<Uint8Array|Buffer>,
 *   remember?: (draft: { sessionId: string, role: string, content: string, clientId: string }) => Promise<void> | void,
 *   wakeTimeoutMs?: number,
 *   logger?: { info?: (m: string) => void, warn?: (m: string) => void, debug?: (m: string) => void },
 * }} options
 */
export function createImagePush(options) {
  const log = options.logger ?? {};
  const owner = Number(options.ownerQq) || 0;

  /**
   * 「等她开口」这一步**必须有上限**（20261105 真机）：
   * `29a41713` 22:00 画好了，`done()` 里 await 了 `wake.wake(...)` 等她说话，
   * 她那一轮正忙 / 正被叫醒 → await 一直挂着，图就那么搁着没发，
   * 日志里连「没推成」都没有（不是判了 ok:false，是压根没走到）。
   * 现在超时就当「她这次没说」，**只发图**——绝不拿模板替她说话。
   */
  const wakeTimeoutMs = Number(options.wakeTimeoutMs) > 0 ? Number(options.wakeTimeoutMs) : 8_000;

  /**
   * @template T
   * @param {Promise<T>} promise
   * @param {number} ms
   * @param {T} fallback
   * @returns {Promise<T>}
   */
  const withDeadline = (promise, ms, fallback) =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(fallback), ms);
      promise
        .then((value) => finish(value))
        .catch((error) => {
          log.warn?.(`出图推送：她这句没拿到（只发图）：${String(error)}`);
          finish(fallback);
        });
    });

  /**
   * 补一条「发过一张图」的记录（旧栈 `store.appendMessage` 等价）。
   *
   * 不补的话，下一轮他说「再亮一点」时，她的上下文里只有 `xi:image` 那段结果提示，
   * 没有「我刚发了张图」这件事。写回本身受 `xi-memory.writeEnabled` 保护，关着就是 no-op。
   */
  const rememberSent = async (/** @type {any} */ job, /** @type {string} */ text) => {
    if (typeof options.remember !== 'function') return;
    const scene = String(job?.scene ?? '').slice(0, 40);
    try {
      await options.remember({
        sessionId: String(job?.sessionId ?? ''),
        role: 'assistant',
        content: text ? `（发了张图：${scene}｜说的是：${text.slice(0, 40)}）` : `（发了张图：${scene}）`,
        clientId: `xi-image:${String(job?.jobId ?? '')}`,
      });
    } catch (error) {
      log.warn?.(`出图记录落库失败（不影响已发出的图）：${String(error)}`);
    }
  };

  /** 群里发起的回群，其余推给橘子 */
  const targetOf = (/** @type {string} */ sessionId) => {
    const group = /^group:(\d+)$/.exec(String(sessionId ?? ''));
    return group ? { kind: 'group', id: Number(group[1]) } : owner > 0 ? { kind: 'private', id: owner } : null;
  };

  const send = async (/** @type {any} */ target, /** @type {any[]} */ segments) => {
    if (!target) return false;
    if (target.kind === 'group') {
      if (typeof options.onebot?.sendGroupMsg !== 'function') return false;
      await options.onebot.sendGroupMsg(target.id, segments);
      return true;
    }
    if (typeof options.onebot?.sendPrivateMsg !== 'function') return false;
    await options.onebot.sendPrivateMsg(target.id, segments);
    return true;
  };

  const imageSegment = async (/** @type {string} */ file) => {
    const readFile = options.readFile;
    if (!readFile || !file) return null;
    try {
      const bytes = await readFile(file);
      const base64 = Buffer.from(bytes).toString('base64');
      return { type: 'image', data: { file: `base64://${base64}` } };
    } catch (error) {
      log.warn?.(`出图推送：图读不出来（只发文字）：${String(error)}`);
      return null;
    }
  };

  return {
    /**
     * 画成了：一条消息 `[她的那句, 图]`。
     * @param {any} job
     */
    async done(job) {
      const target = targetOf(job?.sessionId);
      if (!target) return { ok: false, reason: '没有收件人' };

      let text = '';
      if (target.kind === 'private' && options.wake?.available?.() !== false && typeof options.wake?.wake === 'function') {
        const said = await withDeadline(
          options.wake.wake(
            `你刚画好的一张图出来了：${job?.width ?? '?'}x${job?.height ?? '?'}，seed ${job?.seed ?? '?'}，画的是「${String(job?.scene ?? '').slice(0, 40)}」。图和这句话会一起发给他。`,
          ),
          wakeTimeoutMs,
          /** @type {{ ok: boolean, text?: string }} */ ({ ok: false }),
        );
        if (said?.ok && said.text) text = String(said.text).trim();
        else log.info?.(`出图推送：${wakeTimeoutMs / 1000} 秒内她没说，先只发图`);
      }

      const image = await imageSegment(String(job?.file ?? ''));
      const segments = [...(text ? [{ type: 'text', data: { text } }] : []), ...(image ? [image] : [])];
      if (segments.length === 0) return { ok: false, reason: '没有可发的内容' };
      try {
        await send(target, segments);
        // 发成功了才补记录：下一轮她说「再亮一点」时，上下文里得有「我刚发过一张图」
        await rememberSent(job, text);
        return { ok: true, withText: Boolean(text), withImage: Boolean(image) };
      } catch (error) {
        log.warn?.(`出图推送：发不出去：${String(error)}`);
        return { ok: false, reason: String(error) };
      }
    },

    /**
     * 没画成：只发她那句话（她不说就什么都不发）。
     * @param {any} job
     */
    async failed(job) {
      const target = targetOf(job?.sessionId);
      if (!target || target.kind !== 'private') return { ok: false, reason: '不在私聊里（失败不往群里说）' };
      if (typeof options.wake?.wake !== 'function') return { ok: false, reason: '没有叫醒通道' };
      try {
        const said = await withDeadline(
          options.wake.wake(`你刚才那张图没画成（${String(job?.error ?? '原因不明').slice(0, 80)}），跟他说一句。`),
          wakeTimeoutMs,
          /** @type {{ ok: boolean, text?: string }} */ ({ ok: false }),
        );
        if (!said?.ok || !said.text) return { ok: false, reason: '她没说' };
        await send(target, [{ type: 'text', data: { text: String(said.text).trim() } }]);
        return { ok: true };
      } catch (error) {
        log.warn?.(`出图推送（失败那条）：发不出去：${String(error)}`);
        return { ok: false, reason: String(error) };
      }
    },
  };
}
