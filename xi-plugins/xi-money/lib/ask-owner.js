// @ts-check
/**
 * 「问她一句、等他回」——20261106 补钱域时从旧栈 `src/code/approval.ts` 借的三条口径。
 *
 * 旧栈那套是通用的代码审批，这里只留钱用得上的那一小块（花钱 / 收益确认 / 加额度都没到齐，
 * 所以只做「一条申请 → 等他一句明确的同意或拒绝」）。
 *
 * 三条照旧栈，一条不改：
 *   - **只认他私聊**：群里谁说「同意」都不算；
 *   - **强前缀 + 短句**：整句超过 `MAX_ANSWER_CHARS` 字就不认了；
 *     否则他一句「好啊今天好累」也会被判成同意（旧栈注释专门写了这个坑）。
 *     「好」「嗯」这类太软的字**故意不认**，只认带动词的（同意 / 批准 / 买吧 / 拒绝 / 别买）；
 *   - **迟到不等于执行**：过期后他再回「同意」不生效，只回他一句「过期了」。
 *
 * 同一时刻只挂一条申请：两条并存时一句「同意」到底批了哪个说不清（旧栈靠点名回执解决，
 * 这里直接不让它并存——钱这件事宁可让他再说一遍）。
 */

/** 短句上限：超过就不认（防「好啊今天好累」这种被当成同意） */
const MAX_ANSWER_CHARS = 10;

/** 同意：带动词的才算 */
const APPROVE = /^(同意|批准|可以买|买吧|行吧|准了|买)/;
/** 拒绝 */
const REJECT = /^(拒绝|不同意|不行|别买|不要买|不买|算了|先别)/;

/**
 * 把一句话判成 approve / reject / null（null = 不是回答，按闲聊放过）
 * @param {string} text
 * @returns {'approve'|'reject'|null}
 */
export function parseAnswer(text) {
  const line = String(text ?? '')
    .replace(/\s+/g, '')
    .replace(/[，。！？、,.!?~～]/g, '')
    .trim();
  if (!line || line.length > MAX_ANSWER_CHARS) return null;
  if (APPROVE.test(line)) return 'approve';
  if (REJECT.test(line)) return 'reject';
  return null;
}

/**
 * @param {{
 *   ownerQq: number,
 *   send: (userId: number, message: string) => Promise<unknown>,
 *   logger?: { info?: (t:string)=>void, warn?: (t:string)=>void },
 *   ttlMs?: number,
 * }} options
 */
export function createOwnerAsk(options) {
  const ownerQq = Number(options?.ownerQq ?? 0) || 0;
  const ttlMs = Math.max(60_000, Number(options?.ttlMs ?? 30 * 60_000));
  const logger = options?.logger;

  /** 同一时刻只有一条：`{ kind, resolve, timer, at }` */
  let pending = null;

  const settle = (result, note) => {
    if (!pending) return;
    const { resolve, timer } = pending;
    pending = null;
    if (timer) clearTimeout(timer);
    resolve(result);
    if (note) logger?.info?.(note);
  };

  return {
    /** 现在有没有挂着等他回的申请 */
    get pendingKind() {
      return pending ? pending.kind : null;
    },

    /**
     * 发一条申请给他，然后等他回。
     * @param {{ kind: string, lines: string[], ttlMs?: number }} request
     * @returns {Promise<'approve'|'reject'|'timeout'>}
     */
    async ask(request) {
      const kind = String(request?.kind ?? 'ask');
      const lines = Array.isArray(request?.lines) ? request.lines.filter(Boolean) : [];
      if (!ownerQq) {
        logger?.info?.(`（没配 ownerQq）本来要问他：${lines.join(' / ')}`);
        return 'timeout';
      }
      // 已经挂着一条：不并列，直接当「问不到」——让他先把上一条回完
      if (pending) return 'timeout';

      /*
       * **先挂上，再发**：他要是秒回（消息比 await 先回来），也得能接住。
       * 反过来（先 await send 再挂 pending）会漏掉「发出去那一瞬间他正好回」的窗口。
       */
      const answer = new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pending && pending.kind === kind) settle('timeout', `申请（${kind}）超时作废`);
        }, Math.max(60_000, Number(request?.ttlMs ?? ttlMs)));
        timer.unref?.();
        pending = { kind, resolve, timer, at: Date.now() };
      });

      try {
        await options.send(ownerQq, lines.join('\n'));
      } catch (error) {
        logger?.warn?.(`申请没发出去：${String(error)}`);
        settle('timeout', `申请（${kind}）没发出去，作废`);
        return 'timeout';
      }

      logger?.info?.(`挂了条申请等他回：${kind}`);
      return answer;
    },

    /**
     * 入站消息喂进来：是他的回答就消费掉，返回 true（调用方据此不再当闲聊处理）。
     * @param {{ text: string, isOwnerPrivate: boolean }} input
     * @returns {'approve'|'reject'|'timeout'|null} 消费掉的结果；null = 不是回答
     */
    consume(input) {
      if (!pending) return null;
      if (!input?.isOwnerPrivate) return null;
      const answer = parseAnswer(input.text);
      if (!answer) return null;
      const kind = pending.kind;
      settle(answer, `他回了：${answer}（${kind}）`);
      return answer;
    },

    /** 撤掉（她喊停 / 她不要了） */
    cancel(reason) {
      settle('timeout', `申请撤掉了：${String(reason ?? '')}`);
    },
  };
}