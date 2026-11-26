/**
 * 把 mongodump 目录形式的备份（*.bson + *.metadata.json）导入 MongoDB。
 * 本机没装 mongorestore 时用它替代。
 *
 * 用法：
 *   node scripts/restore-mongodump.mjs [备份目录] [数据库名]
 * 默认：backup/qq_bot  ->  qq_bot
 *
 * 连接串沿用 MONGODB_URI / MONGODB_DB 环境变量（与 src/config.ts 一致）。
 */
import 'dotenv/config';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { BSON, MongoClient } from 'mongodb';

const dumpDir = path.resolve(process.argv[2] ?? 'backup/qq_bot');
const dbName = process.argv[3] ?? process.env.MONGODB_DB ?? 'qq_bot';
const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';

/** 把 bson 文件解析成文档数组 */
function parseBson(buffer) {
  const docs = [];
  let offset = 0;
  while (offset < buffer.length) {
    const size = buffer.readInt32LE(offset);
    if (size <= 0 || offset + size > buffer.length) {
      throw new Error(`BSON 在偏移 ${offset} 处长度异常：${size}`);
    }
    docs.push(BSON.deserialize(buffer.subarray(offset, offset + size)));
    offset += size;
  }
  return docs;
}

const files = (await readdir(dumpDir)).filter((name) => name.endsWith('.bson'));
if (files.length === 0) throw new Error(`${dumpDir} 下没有 .bson 文件`);

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5_000 });
await client.connect();
const db = client.db(dbName);
console.log(`连接：${uri} / 数据库 ${dbName}`);

for (const file of files) {
  const collectionName = path.basename(file, '.bson');
  const docs = parseBson(await readFile(path.join(dumpDir, file)));
  const collection = db.collection(collectionName);

  if (docs.length > 0) {
    // 按 _id 覆盖写入，重复执行不会产生重复数据
    await collection.bulkWrite(
      docs.map((doc) => ({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } })),
      { ordered: false },
    );
  }

  // 还原 *.metadata.json 里的索引定义（_id 索引会自动存在，跳过）
  const metadataFile = path.join(dumpDir, `${collectionName}.metadata.json`);
  const metadata = JSON.parse(await readFile(metadataFile, 'utf8').catch(() => '{"indexes":[]}'));
  for (const index of metadata.indexes ?? []) {
    if (index.name === '_id_') continue;
    // metadata.json 里方向是 EJSON（{"$numberInt":"1"}），转回数字
    const key = Object.fromEntries(
      Object.entries(index.key).map(([field, direction]) => [field, Number(direction?.$numberInt ?? direction)]),
    );
    await collection.createIndex(key, { name: index.name, unique: index.unique === true });
  }

  const total = await collection.countDocuments();
  console.log(`${collectionName}: 导入 ${docs.length} 条，当前共 ${total} 条`);
}

await client.close();
