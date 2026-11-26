// @ts-check
/**
 * 星露谷的经历落点：她玩出了什么结果，压成一行。
 *
 * 只认三件有结果的事（照 MC 那批的口径）：
 *   ① 读档进农场（她真的开始玩了）；
 *   ② 过了一天 / 过了一季——由 `state.time` 的 season + day 变化判，读状态的地方统一判一次；
 *   ③ 关掉游戏。
 *
 * 走路、锄地、种一棵、摸一下 NPC 都不记：那些是动作，不是结果；记下来就是流水账。
 *
 * @typedef {{ kind:string, title:string, detail?:string, source?:string }} ExperienceEntry
 */

const MAX_DETAIL = 200;

/**
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
function clip(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * 从状态里取「哪一季第几天」；没进农场 / 老 mod 没给 time 都返回 null。
 *
 * @param {any} state
 * @returns {{ season:string, day:number, key:string } | null}
 */
export function stateDay(state) {
  if (!state || state.inGame !== true) return null;
  const time = state.time;
  if (!time || typeof time !== 'object') return null;
  const day = Number(time.day);
  if (!Number.isFinite(day)) return null;
  const season = clip(time.season, 12);
  if (!season) return null;
  return { season, day: Math.round(day), key: `${season}|${Math.round(day)}` };
}

/**
 * 「秋 5 日」这种人话；读不到就空串
 * @param {any} state
 * @returns {string}
 */
export function dayLabel(state) {
  const day = stateDay(state);
  return day ? `${day.season} ${day.day} 日` : '';
}

/**
 * 状态 diff：这一天是不是翻页了（过天 / 换季）。没翻就返回 null。
 *
 * 第一次读到状态（before 里没有天数）不算过天——不然一读档就凭空记一条。
 *
 * @param {any} before
 * @param {any} after
 * @returns {ExperienceEntry | null}
 */
export function stardewDayEntry(before, after) {
  const now = stateDay(after);
  if (!now) return null;
  const prev = stateDay(before);
  if (!prev) return null;
  if (prev.key === now.key) return null;

  const seasonChanged = prev.season !== now.season;
  return {
    kind: 'stardew',
    title: seasonChanged ? `过季了（${now.season} ${now.day} 日）` : `过了一天（${now.season} ${now.day} 日）`,
    source: 'stardew',
  };
}

/**
 * 读档进农场 → 一行；读档没成的时候不要用这个。
 *
 * @param {string} [saveName]
 * @param {any} [state]
 * @returns {ExperienceEntry}
 */
export function stardewJoinEntry(saveName, state) {
  const name = clip(saveName, 40);
  /** @type {ExperienceEntry} */
  const entry = {
    kind: 'stardew',
    title: name ? `读档进「${name}」了` : '进农场了',
    source: 'stardew',
  };
  const when = dayLabel(state);
  if (when) entry.detail = clip(`进农场时是 ${when}`, MAX_DETAIL);
  return entry;
}

/**
 * 关掉游戏 → 一行。
 * @returns {ExperienceEntry}
 */
export function stardewLeaveEntry() {
  return { kind: 'stardew', title: '关掉星露谷了', source: 'stardew' };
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

/**
 * @param {((entry:ExperienceEntry) => unknown) | null | undefined} noteExperience
 * @param {any} before
 * @param {any} after
 * @returns {ExperienceEntry | null}
 */
export function noteStardewDay(noteExperience, before, after) {
  return noteSafely(noteExperience, stardewDayEntry(before, after));
}

/**
 * @param {((entry:ExperienceEntry) => unknown) | null | undefined} noteExperience
 * @param {string} [saveName]
 * @param {any} [state]
 * @returns {ExperienceEntry | null}
 */
export function noteStardewJoin(noteExperience, saveName, state) {
  return noteSafely(noteExperience, stardewJoinEntry(saveName, state));
}

/**
 * @param {((entry:ExperienceEntry) => unknown) | null | undefined} noteExperience
 * @returns {ExperienceEntry | null}
 */
export function noteStardewLeave(noteExperience) {
  return noteSafely(noteExperience, stardewLeaveEntry());
}