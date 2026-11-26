#!/usr/bin/env node
// @ts-check
/**
 * 把旧的经历流水（`data/experience/*.jsonl`）导入合并库（Mongo `memories`）。
 *
 * 设计：`md/migrate/记忆与经历合并/记忆与经历合并.md`（批次 B3）
 *
 * **默认只空跑**（dry-run）：读文件、算键、打印「会导多少 / 跳过多少」，一行不写库。
 * 真的写要显式加 `--apply`。这样在不是主库的机器上跑，不会误写。
 *
 * 用法：
 *   node scripts/migrate-experience.mjs                 # 空跑，看数
 *   node scripts/migrate-experience.mjs --apply         # 真导
 *   node scripts/migrate-experience.mjs --dir data/experience --db qq_bot
 *   node scripts/migrate-experience.mjs --apply --limit 50   # 先导 50 条试试
 *
 * 幂等：每个条目的 `clientId` 只依赖内容，导几次都一样；重复键当「已有」跳过。
 * 不删旧文件：这个脚本**从不**写、不删 `data/experience/`。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { insertExperience, ensureExperienceIndexes, experienceClientId } from '../xi-plugins/xi-memory/lib/records.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function parseArgs(argv) {
  const out = { apply: false, dir: 'data/experience', uri: '', db: '', limit: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--dir') out.dir = String(argv[++i] ?? out.dir);
    else if (arg === '--uri') out.uri = String(argv[++i] ?? '');
    else if (arg === '--db') out.db = String(argv[++i] ?? '');
    else if (arg === '--limit') out.limit = Number(argv[++i] ?? 0);
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法：node scripts/migrate-experience.mjs [--apply] [--dir <dir>] [--uri <mongo>] [--db <name>] [--limit N]');
    return;
  }

  const uri = args.uri || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
  const dbName = args.db || process.env.MONGO_DB || 'qq_bot';
  const dir = path.resolve(ROOT, args.dir);

  /** 读所有 oplog 形状的 jsonl；坏行只计数，不中断 */
  const files = [];
  try {
    for (const name of (await fs.readdir(dir)).filter((n) => n.endsWith('.jsonl')).sort()) {
      files.push({ name, full: path.join(dir, name) });
    }
  } catch (error) {
    console.error(`读不到经历目录：${dir}（${String(error)}）`);
    process.exitCode = 1;
    return;
  }
  if (files.length === 0) {
    console.log(`没有 jsonl：${dir}`);
    return;
  }

  /** @type {Array<{ row: any, from: string }>} */
  const rows = [];
  let bad = 0;
  let blank = 0;
  for (const file of files) {
    const raw = await fs.readFile(file.full, 'utf8');
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (!text) {
        blank += 1;
        continue;
      }
      try {
        const row = JSON.parse(text);
        if (!row?.at || !row?.kind) {
          bad += 1;
          continue;
        }
        rows.push({ row, from: file.name });
      } catch {
        bad += 1;
      }
    }
  }

  const limited = args.limit > 0 ? rows.slice(0, args.limit) : rows;
  // 键在本地先算一遍：空跑时也能看出「清单里有没有自相重复」
  const seen = new Set();
  let dupInFile = 0;
  for (const item of limited) {
    const id = experienceClientId(item.row);
    if (seen.has(id)) dupInFile += 1;
    seen.add(id);
  }

  console.log(`目录：${dir}`);
  console.log(`文件 ${files.length} 个 / 有效行 ${rows.length} / 空行 ${blank} / 坏行 ${bad}`);
  console.log(`本次处理 ${limited.length} 条 / 清单内自重复 ${dupInFile} 条（这些导入时会并成一条）`);
  console.log(args.apply ? `模式：**会真写** ${dbName}.memories` : '模式：空跑（不写库；要真写加 --apply）');

  if (!args.apply) {
    const byKind = {};
    for (const item of limited) byKind[item.row.kind] = (byKind[item.row.kind] ?? 0) + 1;
    console.log('按 kind：', JSON.stringify(byKind));
    console.log('（空跑结束。回家那台确认条数对了再加 --apply。）');
    return;
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db(dbName);
    await db.command({ ping: 1 });
    const collection = db.collection('memories');
    await ensureExperienceIndexes(collection);

    let inserted = 0;
    let duplicate = 0;
    let skipped = 0;
    let failed = 0;
    for (const item of limited) {
      try {
        const result = await insertExperience(collection, item.row);
        if (result === 'inserted') inserted += 1;
        else if (result === 'duplicate') duplicate += 1;
        else skipped += 1;
      } catch (error) {
        failed += 1;
        if (failed <= 3) console.warn(`写入失败（${item.from}）：${String(error)}`);
      }
    }

    const total = await collection.countDocuments({ recordType: 'experience' });
    console.log(`结果：新增 ${inserted} / 已存在 ${duplicate} / 跳过 ${skipped} / 失败 ${failed}`);
    console.log(`库里现有经历条目：${total}`);
    // 两个数对不上就说明旧文件里还有没导的，或者键算得不对
    if (inserted + duplicate + skipped + failed !== limited.length) {
      console.warn('⚠ 计数对不上，检查是不是中途抛错没被记到');
    }
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`导入失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});