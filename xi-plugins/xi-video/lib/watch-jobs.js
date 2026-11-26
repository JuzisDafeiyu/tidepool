// @ts-check
/**
 * 「在后台看片」的任务表（D8）。
 *
 * 为什么要有：`video_understand` 原来是同步的——她点了一条 30 分钟的片子，
 * 那一轮就冻在那儿最长 3 分钟。真人不会这样：点一下、接着刷、想起来了再看。
 *
 * 所以：交出去先回「在看了」，真正切帧/拼图/写摘要放后台；跑完把**短版结果**
 * 存进来，等下一轮（他说话 / 她自己的空闲轮）由 `xi-context` 的 `xi:video` 段带给她。
 *
 * 取舍：
 *   - **只在内存里**：进程一重启，没看完的那条就没了。能接受——比把她的回合卡死强。
 *   - **同时最多 N 条**：她自己一分钟内连点十条也不该把 Excel 撑爆；超了就不接，
 *     回一句「手上还有没看完的」。
 *   - 只看「正在跑 / 跑完待取」两件事，不记账、不写盘、不排队重试。
 */

/** @typedef {{ input: string, text: string, at: number, sessionId: string }} WatchDone */

/**
 * @param {{ limit?: number, now?: () => number, recentMinutes?: number }} [options]
 */
export function createWatchJobs(options = {}) {
  const limit = Math.max(1, Number(options.limit ?? 4)) || 4;
  const now = options.now ?? Date.now;
  /** 「取走过、还没过期」留多久：够他下一次开口时她还能提一句 */
  const recentMs = Math.max(0, Number(options.recentMinutes ?? 120)) * 60_000;

  /** 正在跑的 key */
  const running = new Set();
  /** 跑完还没被取走的（新 → 旧） */
  /** @type {WatchDone[]} */
  let done = [];
  /** 取走过但没过期的：下一轮还能提一句「刚才看过」 */
  /** @type {WatchDone[]} */
  let recent = [];
  /** 最近那批只提一次，别每轮都喊「想问就问」——按会话各记一次 */
  /** @type {Set<string>} */
  const recentShownFor = new Set();

  const keyOf = (input) => String(input ?? '').trim();

  return {
    /** 这条正在跑吗 */
    has(input) {
      return running.has(keyOf(input));
    },
    /** 正在跑几条 */
    size() {
      return running.size;
    },
    /** 还能再收一条吗（满了就不接，别默默排队） */
    canStart() {
      return running.size < limit;
    },
    /** 开始跑；已经在跑 / 满了 → false */
    start(input) {
      const key = keyOf(input);
      if (!key || running.has(key) || running.size >= limit) return false;
      running.add(key);
      return true;
    },
    /**
     * 跑完了（成功失败都算）：从「在跑」挪到「待取」。
     * @param {string} input
     * @param {string} text
     * @param {string} [sessionId] 是哪条会话交的（QQ / UI 各一条，别互相抢结果）
     */
    finish(input, text, sessionId = '') {
      const key = keyOf(input);
      running.delete(key);
      done.push({ input: key, text: String(text ?? ''), at: now(), sessionId: String(sessionId ?? '') });
      if (done.length > limit) done = done.slice(-limit);
      // 有新结果了，每条会话都值得再提一次
      recentShownFor.clear();
    },
    /**
     * 取走跑完的结果（只取**本会话**的；别的会话交的留着，别抢）。
     * @param {string} [sessionId] 不传 = 不限会话（老调用方式）
     */
    takeDone(sessionId = '') {
      const wanted = String(sessionId ?? '');
      /** @type {WatchDone[]} */
      const mine = [];
      /** @type {WatchDone[]} */
      const rest = [];
      for (const item of done) {
        if (!wanted || item.sessionId === wanted) mine.push(item);
        else rest.push(item);
      }
      done = rest;
      if (mine.length > 0) recent = [...recent, ...mine].slice(-limit);
      return mine;
    },
    /**
     * 取走过的「刚看完」，没过期的还算数。
     *
     * 为什么留这一手：看完那轮是系统叫醒的，那一轮她说的话发不出去（11-06 定，
     * 20261109 已改）——但「刚看完什么」这个素材得留到他下一轮，不然她连由头都没有。
     * @param {string} [sessionId]
     */
    recentDone(sessionId = '') {
      const stamp = now();
      recent = recent.filter((item) => stamp - item.at <= recentMs);
      const wanted = String(sessionId ?? '');
      return wanted ? recent.filter((item) => item.sessionId === wanted) : recent;
    },
    /**
     * 「刚看过」每个会话只提一次：提过就闭嘴，别每轮都催她「想问就问」。
     * @param {string} [sessionId]
     */
    takeRecentOnce(sessionId = '') {
      const key = String(sessionId ?? '');
      if (recentShownFor.has(key)) return [];
      const list = this.recentDone(key);
      if (list.length > 0) recentShownFor.add(key);
      return list;
    },
    /** 待取几条（给日志 / 自检用） */
    pending() {
      return done.length;
    },
  };
}

/**
 * 把「刚看完的」压成一段能给提示词用的短文本。
 *
 * 为什么不直接塞完整清单：清单 + 图路径一次几千字，每轮都灌进去会把她的话淹了。
 * 短版只留「看了什么 / 讲了什么 / 图在哪」，想看细节再让她自己翻。
 *
 * @param {WatchDone[]} items
 * @param {{ maxChars?: number, maxItems?: number }} [options]
 * @returns {string} 没有内容时返回空串（宿主会当「没有这一段」）
 */
export function formatWatchHint(items, options = {}) {
  const list = Array.isArray(items) ? items.filter((item) => item && item.text) : [];
  if (list.length === 0) return '';

  const maxItems = Math.max(1, Number(options.maxItems ?? 3));
  const maxChars = Math.max(80, Number(options.maxChars ?? 900));

  const lines = ['【刚看完的视频】'];
  let used = lines[0].length;
  for (const item of list.slice(-maxItems)) {
    const text = String(item.text).replace(/\s+/g, ' ').trim();
    const room = maxChars - used;
    if (room <= 20) break;
    const cut = text.length <= room ? text : `${text.slice(0, room - 1)}…`;
    lines.push(`- ${cut}`);
    used += cut.length + 3;
  }
  return lines.join('\n');
}