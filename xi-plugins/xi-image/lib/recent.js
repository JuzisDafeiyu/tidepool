// @ts-check
/**
 * 最近画完的那几张（记忆里的一小段）。
 *
 * 20261105 22:50 橘子真机记录：22:45:43 画好、22:46:06「出图已推送（只有图）」，
 * 22:50:04 又推一张——两张他都收到了，可 22:50 他问「画到哪里了」，
 * 她回「那边又显示没在画」。`status()` 原来只看 queue/current，
 * 刚画完、刚推出去的它完全看不见。这里专门记这段，让 status 能照实说「刚发你了」。
 */
export function createRecentTracker({ keep = 6, clock = () => Date.now(), maxAgeMs = 20 * 60 * 1000 } = {}) {
  /** @type {Array<{jobId:string,preset:string,status:string,file?:string,at:number,pushed:boolean,withText:boolean}>} */
  const items = [];

  return {
    /** 一张画完 / 失败 / 被撤了就记一笔（此时还没发给他） */
    record(job) {
      items.unshift({
        jobId: job.jobId,
        preset: job.preset,
        status: job.status,
        file: job.file,
        at: clock(),
        pushed: false,
        withText: false,
      });
      if (items.length > keep) items.length = keep;
    },
    /** 推送之后打戳：这张真发到他那边了 */
    markPushed(jobId, { ok = true, withText = false } = {}) {
      const item = items.find((entry) => entry.jobId === jobId);
      if (!item) return false;
      item.pushed = ok !== false;
      item.withText = withText === true;
      return true;
    },
    /** 队列空时用这句回他：最近画完的还在这儿，别报「没在画」 */
    summary(ageMs = maxAgeMs) {
      const now = clock();
      const fresh = items.filter((item) => now - item.at <= ageMs);
      if (fresh.length === 0) return '';
      const parts = fresh.map((item) => {
        const ago = Math.max(1, Math.round((now - item.at) / 1_000));
        const howLong = ago < 60 ? `${ago} 秒前` : `${Math.round(ago / 60)} 分钟前`;
        if (item.status === 'done') {
          return item.pushed
            ? `一张${item.preset}画好了（${howLong}），已经发到他那边了`
            : `一张${item.preset}画好了（${howLong}），还没发出去`;
        }
        if (item.status === 'failed') return `一张${item.preset}没画成（${howLong}）`;
        return `一张${item.preset}被撤了（${howLong}）`;
      });
      return `队列里没有正在画的，但最近画完的：${parts.join('；')}。他问「图呢」就照实说已经发过，别说「没在画」。`;
    },
    /** 测试用 */
    peek() {
      return items.slice();
    },
  };
}
