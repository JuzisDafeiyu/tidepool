// @ts-check
/**
 * 用浏览器「刷 B 站」——把刷视频从手机模拟器搬到浏览器（橘子 20261106 定）。
 *
 * 为什么搬：手机上刷一条要过「开 MuMu → 等加载 → 读界面树 → 滑屏 → 复制链接 → 读剪贴板」，
 * 一个模拟器掉线就卡住；浏览器的结果直接来自 DOM，标题、链接都在手上，还省掉剪贴板那一跳。
 *
 * 这一层只管「挑」：读一屏、翻一屏、点开一条、把 URL 递出去。
 * **看懂还是 `video_understand`**（抽帧 + 字幕/ASR），不在网页里真播视频。
 *
 * 这里全是纯函数（能离线测）：真浏览器动作留在 `index.js` 里调 `xiPc.browser`。
 */

/** 首页（推荐流）——未登录也有推荐、不会白屏 */
export const BILI_HOME = 'https://www.bilibili.com/';

/** 一屏最多列几条（再多她挑不过来，也费 token） */
export const FEED_LIMIT = 12;

/** 标题里最多留多少字 */
const TITLE_MAX = 60;

/**
 * 从链接里认 BV 号；认不出返回空串。
 *
 * **原样返回、不改大小写**：BV 号本身区分大小写，翻成小写就打不开了。
 * @param {unknown} url
 * @returns {string}
 */
export function bvOf(url) {
  const text = String(url ?? '');
  const matched = /(BV[0-9A-Za-z]{10})/i.exec(text);
  return matched ? matched[1] : '';
}

/**
 * 把浏览器读回来的链接变成「一屏视频清单」。
 *
 * @param {Array<{text?:string, title?:string, url?:string}>} links `xiPc.browser.extractLinks` / `extractAnchors` 的返回
 * @param {{ limit?:number }} [options]
 * @returns {Array<{ index:number, bv:string, title:string, url:string }>}
 */
export function parseFeedLinks(links, options = {}) {
  const limit = Math.max(1, Math.min(30, Number(options.limit ?? FEED_LIMIT)));
  const out = [];
  const seen = new Set();

  for (const link of Array.isArray(links) ? links : []) {
    const url = String(link?.url ?? '');
    const bv = bvOf(url);
    if (!bv) continue;
    if (seen.has(bv)) continue;

    const title = String(link?.title ?? link?.text ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, TITLE_MAX);
    if (title.length < 4) continue;

    seen.add(bv);
    out.push({ index: out.length + 1, bv, title, url: `https://www.bilibili.com/video/${bv}` });
    if (out.length >= limit) break;
  }

  return out;
}

/** 一行是不是「播放量 点赞 时长」这类统计（不是标题） */
const STATS_LINE = /^\d+(\.\d+)?[万亿]?\s+\d+\s+\d{1,2}:\d{2}(:\d{2})?$/;
/** 一行只有一个数字或「8.6万」（播放量 / 点赞数本来就分两行放，真机就是这样） */
const STATS_TOKEN = /^\d+(\.\d+)?[万亿]?$/;
/** 一行是不是只有时长 */
const DURATION_LINE = /^\d{1,2}:\d{2}(:\d{2})?$/;
/** 一行是不是「up 主 · 3 小时前」这种 */
const BYLINE_LINE = /·\s*(\d+\s*(秒|分钟|小时|天|周|个月)前|刚刚|\d{4}-\d{2}-\d{2}|\d+-\d+)/;
/** 界面上混进卡片的按钮文案（含「不感兴趣 / 撤销」这类浮层） */
const BUTTON_LINE = /^(添加至稍后再看|稍后再看|已关注|关注|广告|弹幕|播放|收藏)$/;
const BUTTON_TEXT = /(添加至稍后再看|稍后再看|不感兴趣|将减少此类内容推荐|撤销)/;

/**
 * 卡片 → 标题：把播放量、时长、up 主那几行剔掉，第一个剩下的才算标题。
 *
 * 信息流的 `<a>` 里往往只有「8.6万 554 06:23」，标题在卡片另一行——
 * 所以从 `extractCards` 的整卡文字里挑，而不是从链接文字里挑。
 *
 * @param {string[]} lines
 * @returns {string}
 */
export function titleFromLines(lines) {
  for (const raw of Array.isArray(lines) ? lines : []) {
    const line = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (line.length < 4) continue;
    if (STATS_TOKEN.test(line)) continue;
    if (STATS_LINE.test(line) || DURATION_LINE.test(line) || BYLINE_LINE.test(line) || BUTTON_LINE.test(line)) {
      continue;
    }
    // 「不感兴趣 / 撤销 / 添加至稍后再看」混在一行里的浮层，认不准就不当标题
    if (BUTTON_TEXT.test(line)) continue;
    return line.slice(0, TITLE_MAX);
  }
  return '';
}

/**
 * 卡片清单 → 一屏视频（跟 `parseFeedLinks` 同一形状）。
 *
 * @param {Array<{url?:string, lines?:string[]}>} cards `xiPc.browser.extractCards` 的返回
 * @param {{ limit?:number }} [options]
 * @returns {Array<{ index:number, bv:string, title:string, url:string }>}
 */
export function parseCards(cards, options = {}) {
  const limit = Math.max(1, Math.min(30, Number(options.limit ?? FEED_LIMIT)));
  const out = [];
  const seen = new Set();

  for (const card of Array.isArray(cards) ? cards : []) {
    const url = String(card?.url ?? '');
    const bv = bvOf(url);
    if (!bv || seen.has(bv)) continue;

    const title = titleFromLines(card?.lines ?? []);
    if (!title) continue;

    seen.add(bv);
    out.push({ index: out.length + 1, bv, title, url: `https://www.bilibili.com/video/${bv}` });
    if (out.length >= limit) break;
  }

  return out;
}

/**
 * 压成她好读的一屏（带序号，方便直接说「第几个」）。
 *
 * @param {Array<{index:number, bv:string, title:string}>} items
 * @param {{ maxChars?:number }} [options]
 * @returns {string} 没有内容返回空串
 */
export function formatFeedList(items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return '';
  const maxChars = Math.max(120, Number(options.maxChars ?? 1200));

  const lines = [];
  let used = 0;
  for (const item of list) {
    const line = `${item.index}. ${item.title}（${item.bv}）`;
    if (used + line.length > maxChars && lines.length > 0) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * 按序号（1 起）或标题里的一段字找那条。
 *
 * @param {Array<{index:number, bv:string, title:string, url:string}>} items
 * @param {number|string} pick
 * @returns {{ index:number, bv:string, title:string, url:string } | null}
 */
export function pickItem(items, pick) {
  const list = Array.isArray(items) ? items : [];
  if (typeof pick === 'number' && Number.isFinite(pick)) {
    return list.find((item) => item.index === Math.round(pick)) ?? null;
  }
  const needle = String(pick ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!needle) return null;
  const exact = list.find((item) => item.title === needle);
  if (exact) return exact;
  return list.find((item) => item.title.includes(needle) || needle.includes(item.title)) ?? null;
}