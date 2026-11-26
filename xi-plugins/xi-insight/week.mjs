// @ts-check
/**
 * 「这周她厚了没有」（0.2 最小视图，等价搬自旧栈 `npm run thick:week`）
 *
 *   node xi-plugins/xi-insight/week.mjs              # 默认回看 7 天
 *   node xi-plugins/xi-insight/week.mjs --days 3
 *   node xi-plugins/xi-insight/week.mjs --json       # 给脚本用
 *   node xi-plugins/xi-insight/week.mjs --no-mongo   # 不连库，只看本地
 *
 * 只读汇总：她主动做了什么 / 拒绝几次 / 心情走势 / 记忆长出什么。
 * **不注册工具、不改她的行为**——这是给橘子判断优先级用的。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWeekView, MESSAGE_SCAN, MEMORY_SCAN, renderWeekView } from './lib/week.js';
import {
  readMongo,
  readMoodState,
  readTraceDocs,
  readTraceDocsFromMongo,
  snapshotsFor,
} from './lib/sources.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

const args = process.argv.slice(2);
const flag = (/** @type {string} */ name) => args.includes(`--${name}`);
const value = (/** @type {string} */ name, /** @type {string} */ fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};

const days = Math.max(1, Number(value('days', process.env.INSIGHT_DAYS ?? '7')) || 7);
const asJson = flag('json');
const useMongo = !flag('no-mongo');

const now = new Date();
const since = new Date(now.getTime() - days * 86_400_000);

const moodFile = process.env.PERSONA_MOOD_STATE_FILE || path.join(repoRoot, 'data/persona/mood.json');
const historyFile =
  process.env.INSIGHT_MOOD_HISTORY || path.join(repoRoot, 'data/insight/mood-history.jsonl');
const traceDir = process.env.AGENT_TRACE_DIR || path.join(repoRoot, 'data/logs');

const traceDocsFromFile = await readTraceDocs(traceDir, since, now);
const moodState = await readMoodState(moodFile);
const tz = process.env.INSIGHT_TZ || undefined;
const snapshots = await snapshotsFor(historyFile, moodState?.energy, since, { tz });

/** @type {any[]|null} */
let traceDocs = traceDocsFromFile;
/** trace 从哪来：file（新栈写的）/ mongo（切主前的历史） */
let traceSource = traceDocs ? 'file' : null;

/** @type {{messages:any[]|null, memories:any[]|null} | null} */
let mongo = null;
if (useMongo) {
  mongo = await readMongo({
    uri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017',
    dbName: process.env.MONGODB_DB || 'qq_bot',
    since,
    messageLimit: MESSAGE_SCAN,
    memoryLimit: MEMORY_SCAN,
  });

  /*
   * 本地没有那几天的 trace 文件 → 退回读 Mongo `agent_traces`。
   * 新栈从 20261103 起才写本地文件，之前的轮次只有库里有；不回退等于换栈就断档。
   */
  if (!traceDocs) {
    traceDocs = await readTraceDocsFromMongo({
      uri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017',
      dbName: process.env.MONGODB_DB || 'qq_bot',
      since,
      until: now,
    });
    if (traceDocs) traceSource = 'mongo';
  }
}

const view = buildWeekView({
  now,
  days,
  tz,
  traceDocs,
  messages: mongo?.messages ?? null,
  messagesTruncated: (mongo?.messages?.length ?? 0) >= MESSAGE_SCAN,
  memories: mongo?.memories ?? null,
  moodState,
  moodSnapshots: snapshots,
});

if (asJson) {
  console.log(
    JSON.stringify(
      { ...view, mongo: Boolean(mongo), trace: Boolean(traceDocs), traceSource },
      null,
      2,
    ),
  );
} else {
  console.log(renderWeekView(view));
  if (!mongo) console.log('\n（没连上 Mongo：第 2、4 项只能给 0，别当真实数字看）');
}