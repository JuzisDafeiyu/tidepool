// @ts-check
/**
 * 往**测试库**灌一小段种子数据：4 条记忆 + 6 条原话。
 *
 * 为什么需要它：这台是测试机、没有旧库数据，但 F3（写入语义）/ F5（记忆闭环）
 * 都得有东西可读写。造一段「他下周去杭州出差、爱喝冰美式、总熬夜」的对话，
 * 正好覆盖 作息(profile) / 偏好(preference) / 事件(event) / 观点(opinion) 四类。
 *
 * 护栏：必须 `--db=` 显式给库名，且库名含 `test`；重复跑按 `(ownerId,key)` / `clientId` 幂等。
 *
 * 用法：
 *   node xi-plugins/tools/seed-test.mjs --db=qq_bot_test
 */
import { MongoClient } from 'mongodb';
import { loadConfig, resolveMemory } from './lib/xi-config.mjs';
import { ensureIndexes } from '../xi-memory/lib/indexes.js';

const args = process.argv.slice(2);
const dbArg = args.find((arg) => arg.startsWith('--db='))?.slice('--db='.length) ?? '';
if (!dbArg) {
  console.error('必须显式写库名：--db=qq_bot_test（只允许测试库）');
  process.exit(2);
}
if (!dbArg.includes('test')) {
  console.error(`拒绝：库名「${dbArg}」不含 test，这不是测试库。`);
  process.exit(2);
}

const memory = resolveMemory(loadConfig());
if (!memory.ownerId) {
  console.error('xi-memory.ownerId 没配（插件页或 bundle patch 里填），种子没有归属。');
  process.exit(2);
}

const now = Date.now();
const day = 86_400_000;

/** 四类记忆各一条：正好覆盖「她记得他 / 她的观点」 */
const MEMORIES = [
  {
    key: '作息',
    type: 'profile',
    importance: 5,
    pinned: true,
    content: '他周一到周五上班，早上八点半出门，晚上六点下班；常熬到快十二点才睡，第二天顶着黑眼圈。',
    createdAt: new Date(now - 10 * day),
  },
  {
    key: '咖啡',
    type: 'preference',
    importance: 4,
    content: '他最爱喝冰美式，不加糖不加奶，喜欢那种纯苦的口感。',
    createdAt: new Date(now - 8 * day),
  },
  {
    key: '杭州出差',
    type: 'event',
    importance: 4,
    content: '他下周要去杭州出差，大概周三走、去三天，说回来给我带点东西。',
    createdAt: new Date(now - 2 * day),
    eventTime: new Date(now + 3 * day),
    place: '杭州',
  },
  {
    key: '熬夜',
    type: 'opinion',
    importance: 3,
    content: '我不喜欢他熬夜，因为第二天会头疼、起不来，我看了也难受。',
    createdAt: new Date(now - 5 * day),
  },
];

/** 一小段对话：给提取 / 摘要 / 原话窗口用 */
const MESSAGES = [
  { role: 'user', text: '我下周要去杭州出差，周三走，大概三天。', ago: 2 * day + 3 * 3_600_000 },
  { role: 'assistant', text: '杭州？那你记得带伞，这几天那边下雨。别又熬夜赶东西。', ago: 2 * day + 2.9 * 3_600_000 },
  { role: 'user', text: '知道啦。对了我想换个喝法，冰美式不加糖真的顶。', ago: 2 * day + 1 * 3_600_000 },
  { role: 'assistant', text: '你终于知道无糖好了。不过别空腹喝，胃会不舒服。', ago: 2 * day + 0.9 * 3_600_000 },
  { role: 'user', text: '早点睡吧，明天还要上班。', ago: 1 * day + 2 * 3_600_000 },
  { role: 'assistant', text: '你先睡，我把这点记完就睡。', ago: 1 * day + 1.9 * 3_600_000 },
];

const client = new MongoClient(memory.mongoUri, { serverSelectionTimeoutMS: 5000 });
await client.connect();
const db = client.db(dbArg);
console.log(`目标：${memory.mongoUri} / ${dbArg}（ownerId=${memory.ownerId}）`);

for (const item of MEMORIES) {
  await db.collection('memories').updateOne(
    { ownerId: memory.ownerId, key: item.key },
    {
      $set: {
        content: item.content,
        type: item.type,
        importance: item.importance,
        pinned: item.pinned === true,
        milestone: item.milestone === true,
        tags: [],
        visibility: 'private',
        trust: 'high',
        eventTime: item.eventTime,
        place: item.place,
        updatedAt: new Date(),
      },
      $setOnInsert: {
        ownerId: memory.ownerId,
        key: item.key,
        createdAt: item.createdAt,
      },
    },
    { upsert: true },
  );
  console.log(`  记忆 ${item.key}（${item.type}/${item.importance}${item.pinned ? '/pinned' : ''}）`);
}

for (const [index, message] of MESSAGES.entries()) {
  const clientId = `seed:${index + 1}`;
  await db.collection('messages').updateOne(
    { clientId },
    {
      $setOnInsert: {
        clientId,
        sessionId: `private:${memory.ownerId}`,
        role: message.role,
        content: message.text,
        createdAt: new Date(now - message.ago),
      },
    },
    { upsert: true },
  );
}

const [memCount, msgCount] = await Promise.all([
  db.collection('memories').countDocuments({ ownerId: memory.ownerId }),
  db.collection('messages').countDocuments({ sessionId: `private:${memory.ownerId}` }),
]);
console.log(`灌完：memories=${memCount}（本 owner）｜messages=${msgCount}`);

// 测试库也把索引建上，否则 F3 的「同 key 唯一」验证不了
await ensureIndexes(db, { info: (msg) => console.log(`  ${msg}`), warn: (msg) => console.warn(`  ${msg}`) });
console.log('下一步：node xi-plugins/tools/doctor.mjs 看索引 / 归属；或跑记忆闭环自测。');

await client.close();
