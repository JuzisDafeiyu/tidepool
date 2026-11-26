// @ts-check
/**
 * 杀戮尖塔的经历落点：一局里的「结果」压成一行。
 *
 * 认这四件（照 MC 那批的口径）：
 *   ① 开了一局；
 *   ② 推进到新的一幕；
 *   ③ 死在第几层 / 通关；
 *   ④ 关掉游戏（由工具那边调）。
 *
 * **不按层记**：一局五十层，每层一条能把她的日子填满，翻起来全是「上了第 7 层」。
 * 死的时候那条里带着层数，一幕一条也够她想起「那天打到哪」。
 *
 * @typedef {{ kind:string, title:string, detail?:string, source?:string }} ExperienceEntry
 */

/** CommunicationMod 的职业枚举 → 她嘴里会怎么说 */
const CLASS_LABEL = {
  IRONCLAD: '铁甲战士',
  THE_SILENT: '静默猎手',
  DEFECT: '故障机器人',
  WATCHER: '观者',
};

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
 * @param {string} name
 * @returns {string}
 */
function classLabel(name) {
  const key = clip(name, 20).toUpperCase();
  return CLASS_LABEL[key] ?? clip(name, 20) ?? '';
}

/**
 * 把两个状态压成「这一下发生了什么」；没有值得记的就返回空数组。
 *
 * @param {any} before 命令下发前的状态
 * @param {any} after 命令执行后的状态
 * @returns {ExperienceEntry[]}
 */
export function spireEntries(before, after) {
  /** @type {ExperienceEntry[]} */
  const entries = [];
  const now = after?.in_game === true ? after.game_state : null;
  if (!now) return entries;

  const prev = before?.in_game === true ? before.game_state : null;
  const cls = classLabel(now.class ?? '');
  const where = `第 ${Number(now.act ?? 0) || '?'} 幕第 ${Number(now.floor ?? 0) || '?'} 层`;

  /*
   * 「开了一局」的判据：
   *   ① 上一份状态还在主菜单（没有 game_state）；
   *   ② 死完之后原地又开一局——层数回到第 1 幕第 0 层。
   */
  const restarted =
    !prev ||
    (now.screen_type === 'NONE' &&
      Number(now.act) === 1 &&
      Number(now.floor) === 0 &&
      (Number(prev.act) !== 1 || Number(prev.floor) !== 0));

  if (restarted) {
    /** @type {ExperienceEntry} */
    const entry = { kind: 'spire', title: cls ? `开了一局（${cls}）` : '开了一局', source: 'spire' };
    if (where) entry.detail = clip(where, MAX_DETAIL);
    entries.push(entry);
    return entries;
  }

  if (Number(now.act) > Number(prev?.act ?? 0)) {
    /** @type {ExperienceEntry} */
    const entry = { kind: 'spire', title: `打到第 ${Number(now.act)} 幕了`, source: 'spire' };
    const detail = [cls, where].filter(Boolean).join(' · ');
    if (detail) entry.detail = clip(detail, MAX_DETAIL);
    entries.push(entry);
  }

  if (now.victory === true && prev?.victory !== true) {
    /** @type {ExperienceEntry} */
    const entry = { kind: 'spire', title: cls ? `通关了（${cls}）` : '通关了', source: 'spire' };
    if (where) entry.detail = clip(where, MAX_DETAIL);
    entries.push(entry);
    return entries;
  }

  if (now.screen_type === 'GAME_OVER' && prev?.screen_type !== 'GAME_OVER') {
    /** @type {ExperienceEntry} */
    const entry = {
      kind: 'spire',
      title: `死在第 ${Number(now.act ?? 0) || '?'} 幕第 ${Number(now.floor ?? 0) || '?'} 层`,
      source: 'spire',
    };
    const hp = Number(now.current_hp);
    const maxHp = Number(now.max_hp);
    const bits = [];
    if (cls) bits.push(cls);
    if (Number.isFinite(hp) && Number.isFinite(maxHp)) bits.push(`倒下时 HP ${hp}/${maxHp}`);
    if (bits.length > 0) entry.detail = clip(bits.join('；'), MAX_DETAIL);
    entries.push(entry);
  }

  return entries;
}

/**
 * 关掉游戏 → 一行。
 * @returns {ExperienceEntry}
 */
export function spireLeaveEntry() {
  return { kind: 'spire', title: '关掉杀戮尖塔了', source: 'spire' };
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
 * 记这一下发生的事（可能不止一条）；经历层没接 / 写失败都不影响她继续玩。
 *
 * @param {((entry:ExperienceEntry) => unknown) | null | undefined} noteExperience
 * @param {any} before
 * @param {any} after
 * @returns {ExperienceEntry[]} 真写下去的条目
 */
export function noteSpireProgress(noteExperience, before, after) {
  const written = [];
  for (const entry of spireEntries(before, after)) {
    const row = noteSafely(noteExperience, entry);
    if (row) written.push(row);
  }
  return written;
}

/**
 * @param {((entry:ExperienceEntry) => unknown) | null | undefined} noteExperience
 * @returns {ExperienceEntry | null}
 */
export function noteSpireLeave(noteExperience) {
  return noteSafely(noteExperience, spireLeaveEntry());
}