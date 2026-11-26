// @ts-check
/**
 * 生图任务存储（等价搬自旧栈 `src/image/store.ts`）
 *
 * MongoDB 主存（`image_jobs`，30 天 TTL），连不上就退到本地 JSON，
 * 重启后仍能回答「刚才那张画好没」——这是文档里点名的验收项。
 *
 * 本地模式与库模式**行为一致**：create / update / get / listRecent / countToday / cleanup。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * @param {{uri:string, dbName:string, dir:string, logger?:any, now?:()=>number}} options
 */
export function createImageStore(options) {
  const log = options.logger ?? { info: () => {}, warn: () => {} };
  const clock = options.now ?? Date.now;
  const localPath = join(options.dir, 'jobs.json');

  /** @type {{updateOne:Function, findOne:Function, find:Function, countDocuments:Function, deleteMany:Function}|null} */
  let jobs = null;
  /** @type {any} */
  let client = null;
  /** @type {Map<string, any>} */
  const local = new Map();
  let loaded = false;

  async function loadLocal() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = await readFile(localPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) for (const item of parsed) local.set(item.jobId, item);
    } catch {
      // 文件不存在是正常的第一次运行
    }
  }

  /** 原子写：tmp + rename，断电不留半个文件 */
  async function persistLocal() {
    try {
      await mkdir(options.dir, { recursive: true });
      const tmp = `${localPath}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify([...local.values()], null, 2), 'utf8');
      await rename(tmp, localPath);
    } catch (error) {
      log.warn?.(`生图任务落本地失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 连库失败不算致命：记一笔，走本地文件（mongodb 不在也能跑） */
  async function init() {
    let MongoClient;
    try {
      ({ MongoClient } = await import('mongodb'));
    } catch (error) {
      log.info?.(`没装 mongodb，生图任务走本地文件：${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    try {
      const created = new MongoClient(options.uri, { serverSelectionTimeoutMS: 3_000 });
      await created.connect();
      const db = created.db(options.dbName);
      await db.command({ ping: 1 });

      const collection = db.collection('image_jobs');
      await collection.createIndex({ jobId: 1 }, { unique: true });
      await collection.createIndex({ ownerId: 1, createdAt: -1 });
      await collection.createIndex({ status: 1, createdAt: 1 });
      await collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

      client = created;
      jobs = collection;
      log.info?.('生图任务存储：MongoDB');
    } catch (error) {
      log.warn?.(`生图任务存储连不上数据库，改走本地文件：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    init,
    /** 当前用的是库还是本地文件（排障 / 自检用） */
    mode() {
      return jobs ? 'mongo' : 'local';
    },

    async create(job) {
      if (jobs) {
        await jobs.updateOne({ jobId: job.jobId }, { $setOnInsert: job }, { upsert: true });
        return;
      }
      await loadLocal();
      local.set(job.jobId, job);
      await persistLocal();
    },

    async update(jobId, patch) {
      const next = { ...patch, updatedAt: clock() };
      if (jobs) {
        await jobs.updateOne({ jobId }, { $set: next });
        return;
      }
      await loadLocal();
      const old = local.get(jobId);
      if (!old) return;
      local.set(jobId, { ...old, ...next });
      await persistLocal();
    },

    async get(jobId) {
      if (jobs) return (await jobs.findOne({ jobId })) ?? null;
      await loadLocal();
      return local.get(jobId) ?? null;
    },

    /** 最近的任务，用于「刚才那张好了没」和状态注入 */
    async listRecent(ownerId, limit = 5) {
      if (jobs) return jobs.find({ ownerId }).sort({ createdAt: -1 }).limit(limit).toArray();
      await loadLocal();
      return [...local.values()]
        .filter((item) => item.ownerId === ownerId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit);
    },

    /** 今天已经提交了多少张，用于每日额度 */
    async countToday(ownerId) {
      const start = new Date(clock());
      start.setHours(0, 0, 0, 0);
      const from = start.getTime();

      if (jobs) {
        return jobs.countDocuments({ ownerId, createdAt: { $gte: from }, status: { $in: ['queued', 'running', 'done'] } });
      }
      await loadLocal();
      // 本地模式与库模式**同口径**：只数 queued/running/done（旧栈这里写成了「!= failed」，
      // 会把 canceled 也算进额度；新栈按库的口径统一，见设计评估）
      return [...local.values()].filter(
        (item) => item.ownerId === ownerId && item.createdAt >= from && ['queued', 'running', 'done'].includes(item.status),
      ).length;
    },

    /** 清掉超过保留天数的记录（图片文件由清理任务单独处理） */
    async cleanup(keepDays) {
      const before = clock() - keepDays * 24 * 60 * 60 * 1_000;
      if (jobs) {
        const result = await jobs.deleteMany({ createdAt: { $lt: before } });
        return result.deletedCount ?? 0;
      }
      await loadLocal();
      let removed = 0;
      for (const [id, item] of local) {
        if (item.createdAt < before) {
          local.delete(id);
          removed += 1;
        }
      }
      if (removed > 0) await persistLocal();
      return removed;
    },

    async close() {
      await client?.close?.().catch?.(() => undefined);
      client = null;
      jobs = null;
    },
  };
}