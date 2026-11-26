// @ts-check
/**
 * 手机域的经历落点：替她记「玩手机玩出了什么」，不是替她记每一步。
 *
 * 只留两个有结果的节点（照 MC 那批的口径）：
 *   ① 一段浏览收工——这一轮点开看过哪几条、动了多少步、玩了多久；
 *   ② 真发出去的那一句——评论 / 回复 / 动态，发出去了就是做过的事。
 *
 * 为什么不按屏记：经历层是「我做过什么」，一步一步记全是「点了 (540,1200)」，
 * 一周后翻起来等于什么都没想起来。
 *
 * 为什么没有「看完一段」单独一条：手机这边没有播放进度这种东西，界面树里看不出
 * 「看完了没有」。所以它落在 ① 的「点开看过哪几条」里——不硬造一个假进度。
 *
 * @typedef {{ kind:string, title:string, detail?:string, durationMin?:number, source?:string }} ExperienceEntry
 */

/** 标题里最多放几条内容名（再多就只是刷屏） */
const TITLES_SHOWN = 3;
const MAX_TITLE = 40;
const MAX_DETAIL = 200;

/**
 * 压成一行、限长
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
function clip(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * 一轮刷手机收工 → 一行经历；这一轮什么都没干成，就返回 null（不占她的日子）。
 *
 * @param {{ minutes?:number, titles?:string[], steps?:number }} info
 * @returns {ExperienceEntry | null}
 */
export function phoneRoundEntry(info = {}) {
  const titles = (info.titles ?? []).map((title) => clip(title, 40)).filter(Boolean);
  const steps = Math.max(0, Math.round(Number(info.steps) || 0));
  const minutes = Math.max(0, Math.round(Number(info.minutes) || 0));
  if (titles.length === 0 && steps === 0) return null;

  const title =
    titles.length > 0
      ? clip(`刷了 ${titles.length} 条内容`, MAX_TITLE)
      : clip(`在手机里动了 ${steps} 步`, MAX_TITLE);

  const parts = [];
  if (titles.length > 0) {
    parts.push(`点开看过${titles.slice(0, TITLES_SHOWN).map((item) => `「${item}」`).join('、')}`);
  }
  if (steps > 0) parts.push(`一共动了 ${steps} 步`);
  if (minutes > 0) parts.push(`玩了 ${minutes} 分钟`);

  /** @type {ExperienceEntry} */
  const entry = { kind: 'phone', title, source: 'phone' };
  const detail = clip(parts.join('；'), MAX_DETAIL);
  if (detail) entry.detail = detail;
  if (minutes > 0) entry.durationMin = minutes;
  return entry;
}

/**
 * 真发出去一条（评论 / 回复 / 动态）→ 一行经历。
 *
 * @param {{ platform?:string, text?:string }} info
 * @returns {ExperienceEntry | null}
 */
export function phoneSendEntry(info = {}) {
  const platform = clip(info.platform, 20);
  const text = clip(info.text, 120);

  /** @type {ExperienceEntry} */
  const entry = {
    kind: 'phone',
    title: platform ? clip(`发了一条（${platform}）`, MAX_TITLE) : '在手机里发了一条',
    source: 'phone',
  };
  if (text) entry.detail = clip(`「${text}」`, MAX_DETAIL);
  return entry;
}

/**
 * 写一轮收工；经历层没接上 / 写失败都不影响她玩手机。
 *
 * @param {((entry:ExperienceEntry) => unknown) | null | undefined} noteExperience
 * @param {{ minutes?:number, titles?:string[], steps?:number }} info
 * @returns {ExperienceEntry | null} 真写下去的那条（没写就是 null）
 */
export function notePhoneRound(noteExperience, info) {
  return noteSafely(noteExperience, phoneRoundEntry(info));
}

/**
 * 写一条「发出去的话」；同上，失败不炸。
 *
 * @param {((entry:ExperienceEntry) => unknown) | null | undefined} noteExperience
 * @param {{ platform?:string, text?:string }} info
 * @returns {ExperienceEntry | null}
 */
export function notePhoneSend(noteExperience, info) {
  return noteSafely(noteExperience, phoneSendEntry(info));
}

/**
 * @param {((entry:ExperienceEntry) => unknown) | null | undefined} noteExperience
 * @param {ExperienceEntry | null} entry
 * @returns {ExperienceEntry | null}
 */
function noteSafely(noteExperience, entry) {
  if (!entry) return null;
  if (typeof noteExperience !== 'function') return null;
  try {
    noteExperience(entry);
    return entry;
  } catch {
    return null;
  }
}