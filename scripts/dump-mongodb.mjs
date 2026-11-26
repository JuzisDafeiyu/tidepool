/**
 * 导出 MongoDB 整库，产物与 mongodump 目录格式一致（*.bson + *.metadata.json）。
 * 本机没装 mongodump（MongoDB Community Server 不自带 database tools）时用它替代，
 * 导出的目录可以直接交给 scripts/restore-mongodump.mjs 还原。
 *
 * 用法：
 *   node scripts/dump-mongodb.mjs                    # 导出到 backup/dump-<时间戳>/<库名>，并打成 zip
 *   node scripts/dump-mongodb.mjs 输出目录            # 指定导出目录
 *   node scripts/dump-mongodb.mjs 输出目录 --no-zip   # 只导出目录，不压缩
 *
 * 连接串沿用 MONGODB_URI / MONGODB_DB 环境变量（与 src/config.ts 一致）。
 * 数据库在线时也可以直接热备：这里用的是普通读，不锁库、不停服。
 */
import 'dotenv/config';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { BSON, MongoClient } from 'mongodb';

// EJSON 挂在 bson 包里，mongodb 顶层不一定导出，取不到就退回普通 JSON
const EJSON = BSON.EJSON ?? { stringify: (value, _replacer, space) => JSON.stringify(value, null, space) };

/** 把 2026-10-21T09:05:03 变成 20261021-090503，给目录名用 */
function timestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

const args = process.argv.slice(2);
const noZip = args.includes('--no-zip');
const cache = args.find((item) => !item.startsWith('--'));

const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const dbName = process.env.MONGODB_DB || 'qq_bot';
// 默认 backup/dump-20261021-090503/qq_bot：目录里保留库名这一层，还原时直接传这个子目录
const dumpDir = path.resolve(cache ?? path.join('backup', `dump-${timestamp()}`, dbName));

await rm(dumpDir, { recursive: true, force: true });
await mkdir(dumpDir, { recursive: true });

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5_000 });
await client.connect();
const db = client.db(dbName);
console.log(`连接：${uri} / 数据库 ${dbName}`);
console.log(`导出到：${dumpDir}`);

/** 单个集合：流式写 bson，再补一份 metadata.json（索引定义，EJSON 编码） */
async function dumpCollection(info) {
  const name = info.name;
  const collection = db.collection(name);
  const bsonFile = path.join(dumpDir, `${name}.bson`);
  const stream = createWriteStream(bsonFile);

  let count = 0;
  let bytes = 0;
  // batchSize 控制游标批次，避免大集合一次性拉进内存
  const cursor = collection.find({}, { batchSize: 1_000 });
  for await (const doc of cursor) {
    const buffer = BSON.serialize(doc);
    bytes += buffer.length;
    count += 1;
    if (!stream.write(buffer)) await once(stream, 'drain');
  }
  await new Promise((resolve, reject) => stream.end((error) => (error ? reject(error) : resolve())));

  // metadata.json 里的方向必须是 EJSON（{"$numberInt":"1"}），还原脚本按这个解析
  const indexes = await collection.indexes().catch(() => []);
  const metadata = {
    options: info.options ?? {},
    indexes,
    collectionName: name,
    db: dbName,
  };
  await writeFile(path.join(dumpDir, `${name}.metadata.json`), EJSON.stringify(metadata, null, 2), 'utf8');

  console.log(`${name}: ${count} 条 / ${bytes} 字节 / ${indexes.length} 个索引`);
  return { name, count, bytes };
}

const collections = (await db.listCollections({}, { nameOnly: false }).toArray()).filter(
  // 视图没有实体文档，跳过
  (info) => info.type !== 'view',
);

if (collections.length === 0) {
  await client.close();
  throw new Error(`数据库 ${dbName} 里没有任何集合，没什么可导出的`);
}

const serverInfo = await db.admin().serverInfo().catch(() => ({}));
await writeFile(
  path.join(dumpDir, 'prelude.json'),
  JSON.stringify({ ServerVersion: serverInfo.version ?? 'unknown', ToolVersion: 'node-driver' }),
  'utf8',
);

const results = [];
for (const info of collections) {
  results.push(await dumpCollection(info));
}

// 文件级别的汇总，方便还原后核对条数
await writeFile(
  path.join(dumpDir, 'manifest.json'),
  JSON.stringify(
    {
      db: dbName,
      uri: uri.replace(/\/\/[^@]*@/, '//***@'),
      exportedAt: new Date().toISOString(),
      collections: results,
      totalDocs: results.reduce((sum, item) => sum + item.count, 0),
      totalBytes: results.reduce((sum, item) => sum + item.bytes, 0),
    },
    null,
    2,
  ),
  'utf8',
);

await client.close();

const totalDocs = results.reduce((sum, item) => sum + item.count, 0);
const totalBytes = results.reduce((sum, item) => sum + item.bytes, 0);
console.log(`完成：${results.length} 个集合 / ${totalDocs} 条 / ${totalBytes} 字节`);

if (noZip) {
  console.log(`未压缩。还原：node scripts/restore-mongodump.mjs "${dumpDir}" ${dbName}`);
} else {
  // tar -a 按扩展名自动选格式，Windows 10+ 自带 bsdtar，能直接产出 zip
  const zipFile = path.join(path.dirname(dumpDir), `${dbName}-${timestamp()}.zip`);
  const packed = spawnSync('tar', ['-a', '-c', '-f', zipFile, '-C', path.dirname(dumpDir), dbName], {
    stdio: 'inherit',
  });
  if (packed.status === 0) {
    console.log(`已打包：${zipFile}`);
  } else {
    console.warn(`打包失败（tar 退出码 ${packed.status}），导出目录仍然可用：${dumpDir}`);
  }
  console.log(`还原：node scripts/restore-mongodump.mjs "${dumpDir}" ${dbName}`);
}
