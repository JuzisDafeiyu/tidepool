// @ts-check
/**
 * 画图结果「等她来说」
 *
 * 旧栈做法：画完 / 失败 → 由系统直接给她发一段定死的话（「没画成：显卡显存不够」）。
 * 用户 20261103 指出这不对：**那是系统在说话，不是她**。
 *
 * 所以这里只存**事件**，不生成给人看的句子：
 *   出图 / 失败 → 落进队列 → 下一轮（他说话，或她自己的空闲轮）
 *   由 `xi-context` 的 `xi:image` 段告诉她「你刚才那张画成了/没画成，原因是什么」，
 *   **说不说、怎么说、要不要抱怨一句，都由她自己定**。
 *
 * 与 `xi-video` 的 watch-jobs 同一套语义：`takeDone()` 取走即清（每件事只说一次）。
 */

/**
 * @param {{ttlMs?: number, max?: number, now?: () => number}} [opts]
 */
export function createImageOutcomes(opts = {}) {
  const ttlMs = Number(opts.ttlMs ?? 6 * 3_600_000);
  const max = Math.max(1, Number(opts.max ?? 5));
  const now = opts.now ?? Date.now;
  /** @type {any[]} */
  let list = [];

  return {
    /** 记一件画图结果（画好 / 没画成）。`sessionId` 用来只回给下这张图的那条会话 */
    push(outcome) {
      list.push({ ...outcome, at: now() });
      if (list.length > max) list.splice(0, list.length - max);
    },

    /**
     * 取走还没说过的（过期的丢掉；取走即清）。
     *
     * 20261110：按会话取。`xi:image` 段在 QQ 私聊和 UI 会话里都会渲染，
     * 不分的话——他在界面先说一句，QQ 里那张图的结果就被界面截走了。
     * @param {string} [sessionId] 不传 = 不限会话（老调用方式）
     */
    take(sessionId = '') {
      const cutoff = now() - ttlMs;
      list = list.filter((item) => item.at >= cutoff);

      const wanted = String(sessionId ?? '');
      if (!wanted) {
        const all = list;
        list = [];
        return all;
      }

      /** @type {any[]} */
      const mine = [];
      /** @type {any[]} */
      const rest = [];
      for (const item of list) {
        if (item.sessionId === wanted) mine.push(item);
        else rest.push(item);
      }
      list = rest;
      return mine;
    },

    /** 排障 / 自检用：看一眼还有几条 */
    count() {
      return list.length;
    },

    peek() {
      return list.slice();
    },
  };
}

/** 一句话说清「画的是什么」，别把整段 prompt 塞进去 */
function sceneOf(job) {
  const raw = String(job?.scene ?? job?.prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '那张图';
  return raw.length > 40 ? `${raw.slice(0, 40)}…` : raw;
}

/**
 * 拼成给她的提示（**不是给他看的话**）。
 * 语气刻意写成「你自己决定说不说」——不许模型把它当模板照抄。
 * @param {any[]} outcomes
 */
export function formatImageHint(outcomes) {
  const items = (outcomes ?? []).filter(Boolean);
  if (items.length === 0) return '';

  const lines = items.map((item) => {
    const job = item.job ?? {};
    const scene = sceneOf(job);
    if (item.status === 'done') {
      const size = job.width && job.height ? `${job.width}x${job.height}` : '';
      const seed = job.seed !== undefined ? `，seed ${job.seed}` : '';
      return `- 画好了：${scene}${size ? `（${size}${seed}）` : ''}${job.file ? `，图在 ${job.file}` : ''}。`;
    }
    const reason = String(item.error ?? '').trim() || '没给出原因';
    return `- 没画成：${scene}——${reason}。`;
  });

  return [
    '【画图结果】你刚才让他/替自己画的那张有结果了：',
    ...lines,
    '',
    '这是你的事，不是通知：想跟他说就说一句（用你自己的话，别照抄上面这行），不想说就记着不提。',
    '说的时候照实——失败原因是什么就说什么，别编、别装还在画，也别把「没画成」说成「已经发你了」。',
  ].join('\n');
}