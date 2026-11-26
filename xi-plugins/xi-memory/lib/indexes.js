// @ts-check
/**
 * 记忆库的索引清单 —— **单一来源**。
 *
 * 为什么单独一个文件：索引要出现在三处（`xi-memory` 建、`doctor` 对比、
 * 将来的迁移脚本核对）。三处各写一份清单，早晚会漂。
 *
 * 清单照旧栈 `src/memory/mongo-store.ts` 的 `init()`，一条不多一条不少：
 * 旧栈只建「有对应查询」的索引，不为好看建索引（写放大）。
 *
 * @typedef {{ collection: 'messages' | 'memories', key: Record<string, 1 | -1>, name: string, unique?: boolean, partial?: boolean }} IndexSpec
 */

/** @type {IndexSpec[]} */
export const EXPECTED_INDEXES = [
  // 按会话取原话（群/私聊各自一段）
  { collection: 'messages', key: { sessionId: 1, createdAt: -1 }, name: 'sessionId_1_createdAt_-1' },
  // 跨会话原话窗口（最近 N 条）
  { collection: 'messages', key: { createdAt: -1 }, name: 'createdAt_-1' },
  // 幂等：同一 clientId 只写一次（部分唯一，老数据没有 clientId 的那批不参与）
  {
    collection: 'messages',
    key: { clientId: 1 },
    name: 'clientId_1',
    unique: true,
    partial: true,
  },
  // 同 key 更新 / 去重（写入语义的地基）
  { collection: 'memories', key: { ownerId: 1, key: 1 }, name: 'ownerId_1_key_1', unique: true },
  // 按重要度取（每轮召回）
  {
    collection: 'memories',
    key: { ownerId: 1, importance: -1, updatedAt: -1 },
    name: 'ownerId_1_importance_-1_updatedAt_-1',
  },
  // 关系档案（每轮全量注入，将来用）
  {
    collection: 'memories',
    key: { ownerId: 1, pinned: 1, importance: -1 },
    name: 'ownerId_1_pinned_1_importance_-1',
  },
  // 里程碑（保证名额，不跟普通记忆抢）
  {
    collection: 'memories',
    key: { ownerId: 1, milestone: 1, importance: -1 },
    name: 'ownerId_1_milestone_1_importance_-1',
  },
  // followup 到期
  { collection: 'memories', key: { ownerId: 1, type: 1, dueAt: 1 }, name: 'ownerId_1_type_1_dueAt_1' },
  // 排除被取代的
  {
    collection: 'memories',
    key: { ownerId: 1, superseded: 1, importance: -1 },
    name: 'ownerId_1_superseded_1_importance_-1',
  },
  // 周视图 / 最近新增
  { collection: 'memories', key: { ownerId: 1, createdAt: -1 }, name: 'ownerId_1_createdAt_-1' },
];

/**
 * 部分唯一索引的过滤条件。
 *
 * 与旧栈 `src/memory/mongo-store.ts` 逐字一致：`{ clientId: { $type: 'string' } }`。
 * 别写成 `$exists: true`——老数据里有 `clientId: null / 空串` 这类文档，
 * `$exists` 会把它们拉进唯一约束，跟旧索引也不是同一个定义（同名不同 options 会直接建不出来）。
 */
export const PARTIAL_CLIENT_ID = { clientId: { $type: 'string' } };

/**
 * 建索引（幂等）。已存在同名同键的索引会被 Mongo 视为成功。
 *
 * 任何一条失败只告警、不抛：记忆库没有索引只是慢，不能让整个插件起不来。
 * 唯一索引撞上历史重复数据时会报 E11000 —— 这应该被 doctor 看见，
 * 而不是在这里静默吞掉，所以错误会原样交给 logger（含 message）。
 *
 * @param {import('mongodb').Db} db
 * @param {{ info: (msg: string) => void, warn: (msg: string) => void }} log
 * @param {IndexSpec[]} [specs]
 * @returns {Promise<{ created: number, failed: Array<{ name: string, message: string }> }>}
 */
export async function ensureIndexes(db, log, specs = EXPECTED_INDEXES) {
  let created = 0;
  /** @type {Array<{ name: string, message: string }>} */
  const failed = [];

  for (const spec of specs) {
    /** @type {Record<string, unknown>} */
    const options = { name: spec.name };
    if (spec.unique) options.unique = true;
    if (spec.partial) options.partialFilterExpression = PARTIAL_CLIENT_ID;

    try {
      await db.collection(spec.collection).createIndex(spec.key, options);
      created += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      /*
       * 「同名索引但选项不同」——20261105 日志里那条
       * `建索引失败 messages.clientId_1：An existing index has the same name as the requested index`。
       * 多半是旧栈建过一份 `clientId_1`（键一样、不一定 unique / partial 不同）。
       *
       * 处理：键一样就**按新定义重建**（先 drop 再 create）。唯一索引重建时若撞上历史重复
       * clientId（E11000），就**保留旧索引**并告警——宁可少一层幂等，也不让插件起不来。
       */
      if (/same name as the requested index/i.test(message)) {
        try {
          const coll = db.collection(spec.collection);
          const existing = (await coll.indexes()).find((index) => index.name === spec.name);
          const sameKey = existing && JSON.stringify(existing.key) === JSON.stringify(spec.key);
          if (sameKey) {
            await coll.dropIndex(spec.name);
            await coll.createIndex(spec.key, options);
            created += 1;
            log.info(`索引 ${spec.collection}.${spec.name} 定义不一致 → 已按清单重建`);
            continue;
          }
          failed.push({ name: spec.name, message: `${message}（同名但键不同，没敢动）` });
          log.warn(`建索引失败 ${spec.collection}.${spec.name}：同名索引键不同，保留原样`);
          continue;
        } catch (rebuildError) {
          const detail = rebuildError instanceof Error ? rebuildError.message : String(rebuildError);
          failed.push({ name: spec.name, message: `重建失败：${detail}` });
          log.warn(`索引 ${spec.collection}.${spec.name} 重建失败（旧索引已保留）：${detail}`);
          continue;
        }
      }
      failed.push({ name: spec.name, message });
      log.warn(`建索引失败 ${spec.collection}.${spec.name}：${message}`);
    }
  }

  if (created > 0) log.info(`索引就绪：${created}/${specs.length}`);
  return { created, failed };
}

/**
 * 对比「库里有什么」与「应该有哪里」，给 doctor 用（只读）。
 *
 * 判据按 `name` 对齐（Mongo 自己也会按这个规则起名），再核对唯一性。
 * 键字段顺序不影响判据，但名字会——所以名字以清单为准。
 *
 * @param {Record<string, Array<{ name?: string, unique?: boolean, key?: Record<string, unknown> }>>} actual 每个集合的索引数组
 * @param {IndexSpec[]} [specs]
 * @returns {{ missing: IndexSpec[], notUnique: IndexSpec[], extra: string[] }}
 */
export function compareIndexes(actual, specs = EXPECTED_INDEXES) {
  /** @type {IndexSpec[]} */
  const missing = [];
  /** @type {IndexSpec[]} */
  const notUnique = [];
  /** @type {string[]} */
  const extra = [];

  const known = new Set(specs.map((spec) => spec.name));

  for (const spec of specs) {
    const list = actual[spec.collection] ?? [];
    const found = list.find((index) => index.name === spec.name);
    if (!found) {
      missing.push(spec);
      continue;
    }
    if (spec.unique === true && found.unique !== true) notUnique.push(spec);
  }

  for (const [collection, list] of Object.entries(actual)) {
    for (const index of list) {
      if (index.name === '_id_') continue;
      if (!known.has(String(index.name))) extra.push(`${collection}.${String(index.name)}`);
    }
  }

  return { missing, notUnique, extra };
}
