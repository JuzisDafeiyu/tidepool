// @ts-check
/**
 * 经历条目进 Mongo（记忆与经历合并 · 批次 B2）
 * 设计：`md/migrate/记忆与经历合并/记忆与经历合并.md`
 *
 * 只做三件事：把旧经历行转成合并库文档、算稳定 clientId、靠唯一索引幂等插入。
 * 不碰读路径：这一批读仍走 `data/experience/*.jsonl`，这里只是多写一份。
 */
import crypto from 'node:crypto';

/** 合并库里区分「记忆条目」与「经历了什么」 */
export const EXPERIENCE_RECORD_TYPE = 'experience';

/** 经历是她的流水，不分人，与日记同口径 */
export const EXPERIENCE_OWNER = 'self';

/**
 * 稳定键：`exp:<at>:<kind>:<title+detail 的短哈希>`。
 * 不用序号：导入可能分月跑、可能重跑，序号一变就重复插入。哈希只依赖内容。
 * 带 title 与 detail：同一天同一 kind 可能有好几条（写了两篇日记），只靠 at 会撞成一条。
 */
export function experienceClientId(row) {
  const at = String(row?.at ?? '');
  const kind = String(row?.kind ?? '');
  const body = `${String(row?.title ?? '')}|${String(row?.detail ?? '')}`;
  const hash = crypto.createHash('sha1').update(body).digest('hex').slice(0, 12);
  return `exp:${at}:${kind}:${hash}`;
}

/** 旧行 → 合并库文档。`at` 存 Date（要排序/索引），原文另存 `atText` 备查 */
export function toExperienceDoc(row, options = {}) {
  const ownerId = String(options.ownerId ?? EXPERIENCE_OWNER);
  const at = new Date(String(row?.at ?? ''));
  return {
    recordType: EXPERIENCE_RECORD_TYPE,
    ownerId,
    clientId: experienceClientId(row),
    at: Number.isNaN(at.getTime()) ? null : at,
    atText: String(row?.at ?? ''),
    kind: String(row?.kind ?? ''),
    title: String(row?.title ?? ''),
    ...(row?.detail ? { detail: String(row.detail) } : {}),
    ...(row?.source ? { source: String(row.source) } : {}),
    v: Number(row?.v ?? 1),
    createdAt: new Date(),
  };
}

/** 插一条经历；重复键当作「已经有了」，不报错 @returns {Promise<'inserted'|'duplicate'|'skipped'>} */
export async function insertExperience(collection, row, options = {}) {
  if (!collection || !row?.at || !row?.kind) return 'skipped';
  const doc = toExperienceDoc(row, options);
  try {
    await collection.insertOne(doc);
    return 'inserted';
  } catch (error) {
    if (error && (error.code === 11000 || error.code === 11001)) return 'duplicate';
    throw error;
  }
}

/** 合并库要的两个索引；记忆条那条 `{ownerId,key}` 不在这里管 */
export async function ensureExperienceIndexes(collection) {
  if (!collection?.createIndex) return;
  await collection.createIndex(
    { clientId: 1 },
    { unique: true, partialFilterExpression: { recordType: EXPERIENCE_RECORD_TYPE } },
  );
  await collection.createIndex({ ownerId: 1, recordType: 1, at: -1 });
}

/**
 * 从合并库翻最近 N 天的经历（新 → 旧）。
 * 单独抽出来是为了能离线测：假 collection 就能验查询条件写没写对。
 */
export async function queryExperience(collection, options = {}) {
  if (!collection?.find) return [];
  const days = Math.max(1, Number(options.days) || 7);
  const limit = Math.max(1, Number(options.limit) || 8);
  const now = options.now instanceof Date ? options.now : new Date();
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return collection
    .find({ recordType: EXPERIENCE_RECORD_TYPE, at: { $gte: since } })
    .sort({ at: -1 })
    .limit(limit)
    .toArray();
}