// @ts-check
/**
 * 周视图的数据源（等价搬自旧栈 `scripts/thick-week.ts` 里那几段取数）
 *
 * 三个来源：
 *   - trace：`data/logs/agent-trace-YYYY-MM-DD.jsonl`（本地文件，断库也能读——旧栈只读 Mongo，
 *     断库时这个维度直接没了，本地文件反而更稳）
 *   - 心情：`data/persona/mood.json` + `data/insight/mood-history.jsonl`
 *   - 记忆：Mongo `messages` / `memories`（没有库就如实说看不到）
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { dayKey } from './week.js';

/** 读一个 jsonl，坏的跳过（不因一行脏数据整份失败） */
export async function readJsonl(file) {
  try {
    const raw = await readFile(file, 'utf8');
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 读 trace 文件：只读落在时间窗内的那几天（文件名带日期）
 * @param {string} dir
 * @param {Date} since
 * @param {Date} until
 */
export async function readTraceDocs(dir, since, until) {
  /** @type {any[]} */
  let files;
  try {
    files = await readdir(dir);
  } catch {
    return null; // 目录都没有 = 没有 trace
  }

  const wanted = new Set();
  for (let at = new Date(since); at <= until; at = new Date(at.getTime() + 86_400_000)) {
    const y = at.getFullYear();
    const m = String(at.getMonth() + 1).padStart(2, '0');
    const d = String(at.getDate()).padStart(2, '0');
    wanted.add(`agent-trace-${y}-${m}-${d}.jsonl`);
  }

  const picked = files.filter((name) => wanted.has(name));
  if (picked.length === 0) return null;

  /** @type {any[]} */
  const docs = [];
  for (const name of picked) {
    for (const row of await readJsonl(join(dir, name))) {
      const at = new Date(row?.ts);
      if (Number.isNaN(at.getTime())) continue;
      if (at < since || at > until) continue;
      docs.push({ ...row, ts: at });
    }
  }
  return docs;
}

/**
 * 从 Mongo `agent_traces` 读（旧栈写的就是这个集合）。
 *
 * 为什么留着这条路：新栈 20261103 起只写本地 `agent-trace-*.jsonl`，可**切主之前**的历史
 * 全在库里（20261103 查：686 条，10-23 ~ 11-01）。本地没有那几天的文件时退回读它，
 * 别让「她自己起了几轮」在换栈那一刻凭空断一截。
 *
 * 连不上 / 没这个集合 → null（报告里照旧说「看不到」，不给 0 骗人）。
 *
 * @param {{uri:string, dbName:string, since:Date, until:Date, limit?:number}} options
 */
export async function readTraceDocsFromMongo(options) {
  /** @type {any} */
  let client;
  try {
    const { MongoClient } = await import('mongodb');
    client = new MongoClient(options.uri, {
      serverSelectionTimeoutMS: 3000,
      connectTimeoutMS: 3000,
    });
    await client.connect();

    const rows = await client
      .db(options.dbName)
      .collection('agent_traces')
      .find({ ts: { $gte: options.since, $lte: options.until } })
      .sort({ ts: 1 })
      .limit(options.limit ?? 5_000)
      .project({ ts: 1, sessionId: 1, internal: 1, isGroup: 1, selfInitiated: 1 })
      .toArray();

    return rows.map((row) => ({
      ts: new Date(row.ts),
      sessionId: row.sessionId,
      internal: row.internal,
      isGroup: row.isGroup,
      selfInitiated: row.selfInitiated,
    }));
  } catch {
    return null;
  } finally {
    await client?.close?.().catch(() => undefined);
  }
}

/** 读当前心情状态 */
export async function readMoodState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 记一条今天的快照并读回本周的。
 *
 * 20261103 改：**同一天只留一条**（按本地日 / 指定时区比较）。
 * 旧栈每跑一次追一条，一天跑 5 次就有 5 个点，走势被自己踩歪。
 *
 * @param {string} file
 * @param {number} energy
 * @param {Date} since
 * @param {{ tz?: string }} [options]
 */
export async function snapshotsFor(file, energy, since, options = {}) {
  if (!file || typeof energy !== 'number') return [];

  const nowDay = dayKey(new Date(), options.tz);
  const rows = (await readJsonl(file)).filter(
    (item) => typeof item?.at === 'number' && typeof item?.energy === 'number',
  );
  // 今天已有的点丢掉，换成这次的能量值
  const kept = rows.filter((item) => dayKey(new Date(item.at), options.tz) !== nowDay);
  const next = [...kept, { at: Date.now(), energy }];

  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${next.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
  } catch {
    // 记不下来不影响报告
  }

  return next.filter((item) => item.at >= since.getTime()).sort((a, b) => a.at - b.at);
}

/**
 * 从 Mongo 读时间窗内的消息与记忆。连不上就返回 null（报告里说「看不到」）。
 *
 * @param {{ uri:string, dbName:string, since:Date, messageLimit:number, memoryLimit:number }} options
 */
export async function readMongo(options) {
  /** @type {any} */
  let client;
  try {
    const { MongoClient } = await import('mongodb');
    client = new MongoClient(options.uri, {
      serverSelectionTimeoutMS: 3000,
      connectTimeoutMS: 3000,
    });
    await client.connect();
    const db = client.db(options.dbName);

    const messages = await db
      .collection('messages')
      .find({ createdAt: { $gte: options.since } })
      .sort({ createdAt: 1 })
      .limit(options.messageLimit)
      .toArray();

    const memories = await db
      .collection('memories')
      .find({ createdAt: { $gte: options.since } })
      .sort({ createdAt: -1 })
      .limit(options.memoryLimit)
      .toArray();

    return {
      messages: messages.map((doc) => ({ role: doc.role, content: doc.content, createdAt: doc.createdAt })),
      memories: memories.map((doc) => ({
        type: doc.type,
        content: doc.content,
        history: doc.history,
        createdAt: doc.createdAt,
      })),
    };
  } catch {
    return null;
  } finally {
    await client?.close?.().catch(() => undefined);
  }
}