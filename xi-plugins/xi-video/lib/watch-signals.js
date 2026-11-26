// @ts-check
/**
 * 看完一条之后的两件小事（D6 剩余）：记一条经历、把主题喂给喜好档案。
 *
 * 为什么放在工具返回之后而不是另起一轮：
 * 新栈 `video_understand` 是同步工具，摘要就在她那一轮的返回里——「发不发」她当场就能定。
 * 旧栈那套「另起一轮问她要不要分享」在新栈里没有落点，也不需要（不替她开局）。
 *
 * 为什么不再搬一份「口味真源」：
 * 旧栈 `src/video/taste.ts` 是主题真源，再镜像进统一喜好档案；新栈 `xi-preferences`
 * 已经是唯一的喜好档案（每轮注入、有漂移、有 `noteBehavior`）。再存一份分数就会两套打架，
 * 所以这里只**喂信号**，不做第二真源。
 *
 * 注意：这两件事都是「流水」，不是「读后感」。
 * 记的是「看过《X》」，不是「我觉得 X 好看」——她的观感归她自己写（手账 / remember）。
 */

/**
 * 看片主题进喜好档案的步长：**跟玩手机 / 玩游戏一样，很小**（橘子 20261106 定）。
 *
 * 视频是天天能刷的，主题又一条最多三个；一次 +1 的话刷几天就「喜欢萌宠、喜欢搞笑、
 * 喜欢整活」挂满三行。0.2 是「五个不同日子刷到同一个主题才算喜欢」，之前只算「有点意思」。
 */
export const WATCH_TOPIC_STEP = 0.2;

/**
 * 看完之后、只在「刚看完」那一轮出现的一段提示：要不要留两句手账。
 *
 * 口径是橘子 20261106 定的（待办 c5c05bb7）：
 *   - **不写摘要式读后感**：分开「视频里说的 / 我自己确认的 / 我猜的」，以后才分得清哪些是自己想明白的；
 *   - 没看全的地方要标出来，别把没覆盖当成没发生；
 *   - 真有没弄明白的，可以问一句——**一条最多一问**，不想问就不问，他不答也别追。
 *
 * 为什么只是一段提示、不加工具：她已经有 `diary_write`（自己的本子）与记忆；再来一个「手账工具」
 * 就是替她规定怎么写。这里只在她刚看完的时候提醒一句「可以留」，写不写、怎么写由她。
 */
export const WATCH_NOTE_HINT = [
  '【看完之后】（想留就留，不写也行）',
  '- 想留就写进本子（diary_write）：先「视频里说的」，再分开写「我自己确认的」「我猜的」，别写成一段观后感。',
  '- 没看全的地方标「这块没看到」；日记改不了，说错了就在下一条里更正。',
  '- 有没弄明白的，这会儿就能问（你说的会发给他）；一条视频最多问一个，不想问就不问，他不答别追。',
].join('\n');

/** 摘要压成一行时的上限（经历 detail 限长 200，这里更短，免得流水变成本事） */
export const MAX_DIGEST = 80;

/**
 * 看完一条之后的情绪冲击（旧栈 `src/video/index.ts` 的 `fallbackScore`，逐字等价）。
 *
 * 为什么只剩这条规则兜底：旧栈优先让 Laya 打分（±2），新栈还没接 Laya；
 * 但「看视频对心情零影响」是旧文档点名的坑，所以先保留轻量版：只数几个明显的正负词，
 * 给 -1 / 0 / +1。正负都出现时归 0（不猜）。
 *
 * @param {unknown} text
 * @returns {number} -1 / 0 / 1
 */
export function scoreVideoMood(text) {
  const value = String(text ?? '');
  if (!value) return 0;
  const positive = /(可爱|治愈|开心|好笑|厉害|温柔|暖|喜欢|漂亮|美好|感动)/;
  const negative = /(难过|恐怖|恶心|糟糕|难受|孤独|讨厌|气愤|悲伤|痛苦)/;
  const positiveHit = positive.test(value);
  const negativeHit = negative.test(value);
  if (positiveHit === negativeHit) return 0;
  return positiveHit ? 1 : -1;
}

/**
 * 把摘要压成一行（保留前 80 字）。
 * @param {unknown} digest
 * @returns {string}
 */
export function clipDigest(digest) {
  const flat = String(digest ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  return flat.length <= MAX_DIGEST ? flat : `${flat.slice(0, MAX_DIGEST - 1)}…`;
}

/**
 * 从链接 / 路径猜来源（只用于经历里那行 source，猜不出就留空，不硬编）。
 * @param {string} input
 * @returns {string}
 */
export function sourceOf(input) {
  const text = String(input ?? '').toLowerCase();
  if (/bilibili\.com|b23\.tv|bili2233/.test(text)) return 'bilibili';
  if (/xiaoheihe\.com/.test(text)) return 'xiaoheihe';
  if (/^https?:\/\//.test(text)) return 'video';
  return 'local';
}

/**
 * 造一条「看过」的经历。
 * @param {{title?:unknown, digest?:unknown, input?:unknown, minutes?:unknown}} payload
 * @returns {{kind:string, title:string, detail?:string, source?:string, durationMin?:number} | null}
 */
export function buildWatchExperience(payload) {
  const title = String(payload?.title ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (!title) return null;

  /** @type {{kind:string, title:string, detail?:string, source?:string, durationMin?:number}} */
  const entry = { kind: 'watch', title };

  const detail = clipDigest(payload?.digest);
  if (detail) entry.detail = detail;

  const source = sourceOf(String(payload?.input ?? ''));
  if (source) entry.source = source;

  const minutes = Number(payload?.minutes ?? 0);
  if (Number.isFinite(minutes) && minutes > 0) entry.durationMin = Math.min(24 * 60, Math.round(minutes));

  return entry;
}

/**
 * 摘要给的 topics → 该喂给喜好档案的主题（去空、去重、限 3 个）。
 * @param {unknown} topics
 * @returns {string[]}
 */
export function topicsToFeed(topics) {
  if (!Array.isArray(topics)) return [];
  const out = [];
  for (const raw of topics) {
    const clean = String(raw ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 20);
    if (!clean || out.includes(clean)) continue;
    out.push(clean);
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * 把看完一条的两个信号送出去。**尽力而为**：任一服务没接上就跳过，绝不让看片失败。
 *
 * @param {{memory?: any, preferences?: any}} services
 * @param {{title?:unknown, digest?:unknown, topics?:unknown, input?:unknown, minutes?:unknown, selfPlayed?: boolean}} payload `selfPlayed` = 这一条是不是她自己刷到、自己决定看的
 * @param {{debug?:Function, warn?:Function}} [logger]
 * @returns {{experience: any|null, topics: string[]}}
 */
export function applyWatchSignals(services, payload, logger = {}) {
  /** @type {{experience: any|null, topics: string[]}} */
  const done = { experience: null, topics: [] };

  /*
   * 只在她**自己起意**的那一轮记（自己玩手机 / 空闲里自己决定看的那段）。
   *
   * 他贴个链接让她看：算「看过」（`watched` 已经记了，同一条不重复花钱），
   * 但**不进她的经历、更不改她的喜好**——那是他的口味，不是她挑的。
   * 她该有自己的生活，而不是「他看什么她就喜欢什么」（用户 20261103）。
   */
  if (payload?.selfPlayed !== true) {
    logger.debug?.('不是她自己挑的：只记看过，不动她的经历和喜好');
    return done;
  }

  const entry = buildWatchExperience(payload);
  if (entry && typeof services?.memory?.noteExperience === 'function') {
    try {
      done.experience = services.memory.noteExperience(entry) ?? null;
    } catch (error) {
      logger.warn?.(`记视频经历失败：${String(error)}`);
    }
  }

  const topics = topicsToFeed(payload?.topics);
  if (topics.length > 0 && typeof services?.preferences?.noteBehavior === 'function') {
    for (const topic of topics) {
      try {
        /*
         * 主题也只加一点点（WATCH_TOPIC_STEP）：视频天天能刷，一次 +1 的话
         * 几天就「喜欢萌宠、喜欢搞笑、喜欢整活」挂满。五天刷到同一个主题才算喜欢。
         */
        services.preferences.noteBehavior(topic, 'topic', { step: WATCH_TOPIC_STEP });
        done.topics.push(topic);
      } catch (error) {
        logger.warn?.(`喂口味信号失败（${topic}）：${String(error)}`);
      }
    }
  }

  if (done.experience || done.topics.length > 0) {
    logger.debug?.(
      `看完记下了：经历 ${done.experience ? '有' : '无'}，主题 ${done.topics.length ? done.topics.join('、') : '无'}`,
    );
  }
  return done;
}