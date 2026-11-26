// @ts-check
/**
 * 给橘子看的「她最近的日子」。
 *
 * 为什么要有：注入里只有计数（写东西 3 篇），他看不到她具体写了什么、学了什么，
 * 也就没法判断她是不是真的在活。这个脚本直接翻 `data/experience/*.jsonl`。
 *
 * 用法：
 *   node xi-plugins/tools/life.mjs            最近 7 天
 *   node xi-plugins/tools/life.mjs 30         最近 30 天
 *   node xi-plugins/tools/life.mjs 7 --json   机器可读
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExperienceStore, formatExperienceLines } from '../xi-memory/lib/experience.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const DATA = path.join(REPO, 'data');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const days = Math.max(1, Math.min(365, Number(args.find((arg) => !arg.startsWith('--')) ?? 7) || 7));

const store = createExperienceStore(path.join(DATA, 'experience'), {
  warn: (msg) => console.error(`! ${msg}`),
});
const rows = store.recent(days, { limit: 200 });

if (asJson) {
  console.log(JSON.stringify({ days, total: rows.length, rows }, null, 2));
  process.exit(0);
}

if (rows.length === 0) {
  console.log(`最近 ${days} 天她没有记下任何经历（她可能还没做、也可能在休息）。`);
  process.exit(0);
}

const summary = store.summary(days);
const parts = summary.byKind.map(([kind, count]) => `${kind}:${count}`).join('｜');
console.log(`【她最近 ${days} 天】共 ${rows.length} 件（${parts}）`);
for (const line of formatExperienceLines(rows, { limit: 100, detailMax: 120 })) {
  console.log(`  ${line}`);
}
console.log('\n（来源：data/experience/YYYY-MM.jsonl；append-only，不经过模型）');