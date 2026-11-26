// @ts-check
/**
 * 记忆的写入语义 —— 「同 key 更新 / 取代 / 历史版本 / 里程碑只增 / 关系档案名额」。
 *
 * 逐条照旧栈 `src/memory/mongo-store.ts` 的 `applyUpsertMemory`，
 * 不发明新规则；差别只有两处（都是新栈的边界）：
 *   - 不依赖 `MongoClient` 实例，只依赖传进来的 collection（好测）；
 *   - 配置用常量 + 参数，不读 `src/config.ts`。
 *
 * 为什么值得搬：`$setOnInsert` 只插不改，等于她永远停在第一次写下的结论。
 * 人不是这么记事的——他会改口，她的看法也会变。
 *
 * @typedef {{ enabled: boolean, pinnedMax: number, importanceMonotonic: boolean }} Promotion
 * @typedef {{ content?: string, milestone?: boolean, history?: Array<{content: string, at: Date, milestone?: boolean}>, historyArchive?: string, updatedAt?: Date, importance?: number, importanceBoostedAt?: Date, pinned?: boolean }} PreviousMemory
 * @typedef {{ key: string, content: string, type?: string, importance?: number, tags?: string[], dueAt?: Date, milestone?: boolean, pinned?: boolean, trust?: string, source?: string, sourceType?: string, visibility?: string, eventTime?: Date, place?: string, feeling?: string, supersedes?: string[], relatedKeys?: string[], sourceFrom?: string, sourceTo?: string }} MemoryInput
 */

/** 每个 key 保留多少个完整历史版本（照旧栈） */
export const HISTORY_MAX = 8;
/** 压缩痕迹最多几行（含一行省略提示） */
const ARCHIVE_LINES = 5;
/** 压进痕迹时每条保留多少字 */
const ARCHIVE_PREVIEW = 40;
const OMIT_PREFIX = '…（更早还有';

/** 重要度累积：同 key 7 天内再被提起 +1，一天最多一次 */
const BOOST_WINDOW_MS = 7 * 24 * 3600_000;
const BOOST_COOLDOWN_MS = 24 * 3600_000;

/** 默认晋升设置（与旧栈默认一致） */
export const DEFAULT_PROMOTION = { enabled: true, pinnedMax: 50, importanceMonotonic: true };

/** 夹到 1~5 的整数 */
export function clampImportance(value) {
  if (!Number.isFinite(Number(value))) return 3;
  return Math.min(5, Math.max(1, Math.round(Number(value))));
}

/**
 * 重要度只增不减 + 反复提起时自己往上走。
 *
 * @param {number} incoming 这次提取给的值
 * @param {PreviousMemory | null} previous 库里旧文档（新建为 null）
 * @param {Promotion} settings
 * @param {Date} now
 * @returns {{ importance: number, boost: boolean }}
 */
export function mergeImportance(incoming, previous, settings, now) {
  const next = clampImportance(incoming);
  if (!settings.enabled || !settings.importanceMonotonic || !previous) {
    return { importance: next, boost: false };
  }
  const old = clampImportance(previous.importance ?? next);
  let value = Math.max(old, next);
  let boost = false;

  const lastSeen = previous.updatedAt?.getTime() ?? 0;
  const lastBoost = previous.importanceBoostedAt?.getTime() ?? 0;
  const withinWindow = now.getTime() - lastSeen <= BOOST_WINDOW_MS;
  const cooled = lastBoost === 0 || now.getTime() - lastBoost >= BOOST_COOLDOWN_MS;

  if (withinWindow && cooled && value < 5) {
    value += 1;
    boost = true;
  }
  return { importance: clampImportance(value), boost };
}

/** 本地日（YYYY-MM-DD） */
function formatDay(at) {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return '——';
  const pad = (value) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** 压成一行并截断 */
function clip(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/** 拆出痕迹内容行，并把已有省略次数累加回来 */
function splitArchive(archive) {
  /** @type {string[]} */
  const lines = [];
  let omitted = 0;
  for (const raw of String(archive ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith(OMIT_PREFIX)) {
      const matched = /(\d+)/.exec(line);
      if (matched) omitted += Number(matched[1]);
      continue;
    }
    lines.push(line);
  }
  return { lines, omitted };
}

/**
 * 把旧版本压进历史：完整版本最多 8 条，溢出的折成痕迹（首行是起点）。
 *
 * @param {{history?: Array<{content: string, at: Date, milestone?: boolean}>, archive?: string} | undefined} state
 * @param {{content: string, at: Date, milestone?: boolean}} version
 */
export function appendVersion(state, version) {
  const history = [...(state?.history ?? []), version].sort((a, b) => a.at.getTime() - b.at.getTime());
  let archive = state?.archive ?? '';

  while (history.length > HISTORY_MAX) {
    const oldest = history.shift();
    if (!oldest) break;
    const { lines, omitted } = splitArchive(archive);
    lines.push(`[${formatDay(oldest.at)}] ${oldest.milestone === true ? '★ ' : ''}${clip(oldest.content, ARCHIVE_PREVIEW)}`);
    let dropped = omitted;
    while (lines.length > ARCHIVE_LINES - 1) {
      if (lines.length < 2) break;
      lines.splice(1, 1);
      dropped += 1;
    }
    if (dropped > 0) lines.push(`${OMIT_PREFIX} ${dropped} 次变化）`);
    archive = lines.join('\n');
  }

  return { history, archive };
}

/**
 * 从一组 pinned 里挑该降级的那条（importance 最低、updatedAt 最老；里程碑不参与）。
 *
 * @param {Array<{key: string, importance?: number, updatedAt?: Date, milestone?: boolean}>} items
 * @returns {string | null}
 */
export function pickPinnedToDowngrade(items) {
  const candidates = items.filter((item) => item.milestone !== true);
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const ai = Number(a.importance ?? 0);
    const bi = Number(b.importance ?? 0);
    if (ai !== bi) return ai - bi;
    return (a.updatedAt?.getTime() ?? 0) - (b.updatedAt?.getTime() ?? 0);
  });
  return sorted[0]?.key ?? null;
}

/**
 * 关联校验：只留「真实存在、未被取代」的 key（最多 3 个、去掉自己）。
 *
 * @param {import('mongodb').Collection} collection
 * @param {string} ownerId
 * @param {string[]} keys
 * @param {string} selfKey
 * @returns {Promise<string[]>}
 */
export async function filterExistingKeys(collection, ownerId, keys, selfKey) {
  const wanted = [...new Set((keys ?? []).map((key) => String(key ?? '').trim()))]
    .filter((key) => key.length > 0 && key !== selfKey)
    .slice(0, 3);
  if (wanted.length === 0) return [];
  const rows = await collection
    .find({ ownerId, key: { $in: wanted }, superseded: { $ne: true } }, { projection: { key: 1 } })
    .toArray();
  return rows.map((row) => String(row.key));
}

/**
 * 真正写一条记忆：读旧文档 → 算更新 → upsert → 标记被取代 → 关系档案回收。
 *
 * @param {import('mongodb').Collection} collection
 * @param {string} ownerId
 * @param {MemoryInput} item
 * @param {{ at?: Date, settings?: Promotion, relatedKeys?: string[], log?: { info?: (msg: string) => void, warn?: (msg: string) => void } }} [options]
 * @returns {Promise<{ updated: boolean, created: boolean, importance: number, boost: boolean, contradicts: string[], versioned: boolean, downgraded: string | null }>}
 */
export async function writeMemory(collection, ownerId, item, options = {}) {
  const at = options.at ?? new Date();
  const settings = options.settings ?? DEFAULT_PROMOTION;
  const log = options.log ?? {};

  const previous = /** @type {PreviousMemory | null} */ (
    await collection.findOne(
      { ownerId, key: item.key },
      { projection: { content: 1, milestone: 1, history: 1, historyArchive: 1, updatedAt: 1, importance: 1, importanceBoostedAt: 1, pinned: 1 } },
    )
  );

  const merged = mergeImportance(item.importance ?? 3, previous, settings, at);

  const versioned =
    previous && previous.content !== item.content
      ? appendVersion(
          { history: previous.history ?? [], archive: previous.historyArchive ?? '' },
          { content: String(previous.content ?? ''), at: previous.updatedAt ?? at, milestone: previous.milestone === true },
        )
      : null;

  /** 被取代的旧 key：去重、去掉自己、最多 2 个 */
  const contradicts = [...new Set(item.supersedes ?? [])]
    .map((key) => String(key ?? '').trim())
    .filter((key) => key.length > 0 && key !== item.key)
    .slice(0, 2);

  /** @type {Record<string, unknown>} */
  const set = {
    content: item.content,
    type: item.type ?? 'fact',
    importance: merged.importance,
    tags: item.tags ?? [],
    dueAt: item.dueAt ?? null,
    updatedAt: at,
    // 重新写入 = 重新有效
    superseded: false,
  };
  if (item.pinned !== undefined) set.pinned = item.pinned === true;
  if (item.milestone === true) set.milestone = true;
  if (options.relatedKeys && options.relatedKeys.length > 0) set.relatedKeys = options.relatedKeys;
  if (item.trust) set.trust = item.trust;
  if (item.source) set.source = item.source;
  if (item.sourceType) set.sourceType = item.sourceType;
  if (item.visibility) set.visibility = item.visibility;
  if (item.eventTime) set.eventTime = item.eventTime;
  if (item.place) set.place = item.place;
  if (item.feeling) set.feeling = item.feeling;
  if (item.sourceFrom) set.sourceFrom = item.sourceFrom;
  if (item.sourceTo) set.sourceTo = item.sourceTo;
  if (contradicts.length > 0) set.contradicts = contradicts;
  if (merged.boost) set.importanceBoostedAt = at;
  if (versioned) {
    set.history = versioned.history;
    set.historyArchive = versioned.archive;
  }

  /** @type {Record<string, unknown>} */
  const setOnInsert = { ownerId, key: item.key, createdAt: at };
  // 身份 / 称呼类天然属于「关系档案」：新建时自动 pinned（照旧栈一次性迁移的判据）
  if (previous == null && item.pinned === undefined && item.type === 'profile') setOnInsert.pinned = true;

  /** @type {Record<string, ''>} */
  const unset = { supersededBy: '', supersededAt: '' };
  if (item.type === 'followup') unset.askedAt = '';

  await collection.updateOne({ ownerId, key: item.key }, { $set: set, $setOnInsert: setOnInsert, $unset: unset }, { upsert: true });

  if (contradicts.length > 0) {
    await collection.updateMany(
      { ownerId, key: { $in: contradicts } },
      { $set: { superseded: true, supersededAt: at, supersededBy: item.key } },
    );
  }

  const downgraded = await recyclePinned(collection, ownerId, settings, at, log);

  return {
    updated: previous != null,
    created: previous == null,
    importance: merged.importance,
    boost: merged.boost,
    contradicts,
    versioned: versioned != null,
    downgraded,
  };
}

/**
 * 关系档案名额回收：超上限时把最老最低的一条降级（不删），里程碑不参与。
 *
 * @param {import('mongodb').Collection} collection
 * @param {string} ownerId
 * @param {Promotion} settings
 * @param {Date} at
 * @param {{ warn?: (msg: string) => void, info?: (msg: string) => void }} log
 * @returns {Promise<string | null>}
 */
export async function recyclePinned(collection, ownerId, settings, at, log = {}) {
  if (!settings.enabled) return null;
  const total = await collection.countDocuments({ ownerId, pinned: true });
  if (total <= settings.pinnedMax) return null;

  const items = await collection
    .find({ ownerId, pinned: true })
    .project({ key: 1, importance: 1, updatedAt: 1, milestone: 1 })
    .toArray();
  const key = pickPinnedToDowngrade(/** @type {any} */ (items));
  if (!key) {
    log.warn?.('关系档案已满，但没有可降级的条目（全是里程碑）');
    return null;
  }
  await collection.updateOne({ ownerId, key }, { $set: { pinned: false, updatedAt: at } });
  log.info?.(`关系档案已满（${total}/${settings.pinnedMax}），降级最老最低的一条：${key}`);
  return key;
}
