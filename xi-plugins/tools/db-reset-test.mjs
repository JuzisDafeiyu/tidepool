// @ts-check
/**
 * 清空**测试库**的 messages / memories（给 F3 / F5 反复重来用）。
 *
 * 三条护栏，一条都不能省：
 *   1. 库名必须含 `test`，且必须用 `--db=` 显式写出来 —— 连错库（例如旧机的 qq_bot）直接拒；
 *   2. 不带 `--yes` 只打印条数，不删；
 *   3. 集合名写死，不接受参数指定 —— 只动 `messages` / `memories`，日记 / 账本 / 知识库一个不碰。
 *
 * 用法：
 *   node xi-plugins/tools/db-reset-test.mjs --db=qq_bot_test          # 只看条数
 *   node xi-plugins/tools/db-reset-test.mjs --db=qq_bot_test --yes    # 真删
 */
import { MongoClient } from 'mongodb';
import { loadConfig, resolveMemory } from './lib/xi-config.mjs';

const COLLECTIONS = ['messages', 'memories'];

const args = process.argv.slice(2);
const dbArg = args.find((arg) => arg.startsWith('--db='))?.slice('--db='.length) ?? '';
const yes = args.includes('--yes');

if (!dbArg) {
  console.error('必须显式写库名：--db=qq_bot_test（只允许测试库）');
  process.exit(2);
}
if (!dbArg.includes('test')) {
  console.error(`拒绝：库名「${dbArg}」不含 test，这不是测试库。`);
  process.exit(2);
}

const memory = resolveMemory(loadConfig());
const client = new MongoClient(memory.mongoUri, { serverSelectionTimeoutMS: 5000 });
await client.connect();
const db = client.db(dbArg);

console.log(`目标：${memory.mongoUri} / ${dbArg}`);
console.log(`将处理：${COLLECTIONS.join(' / ')}（其它集合不动）`);

/** @type {Record<string, number>} */
const counts = {};
for (const name of COLLECTIONS) {
  counts[name] = await db.collection(name).countDocuments();
  console.log(`  ${name}: ${counts[name]} 条`);
}

if (!yes) {
  console.log('\n只是看看，没删。要真删加 --yes。');
  await client.close();
  process.exit(0);
}

for (const name of COLLECTIONS) {
  const result = await db.collection(name).deleteMany({});
  console.log(`  ${name}: 已删 ${result.deletedCount} 条`);
}

await client.close();
console.log('清空了。');
