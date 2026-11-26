/**
 * 周报：这周她厚了没有（简化版）
 *
 * 照旧栈 src/insight/week.ts 的精神：只读、离线跑、给橘子看，
 * 不注册工具、不进她的上下文。
 *
 * 旧栈要 4 个维度：主动轮次 / 拒绝 / 情绪 / 记忆新增。dsh 里 trace 不好拿，
 * 这里先统计 data/ 下能拿到的：日记 / 待办完成 / 账本流水 / 心情。
 *
 * 用法：node xi-plugins/tools/insight-week.mjs [天数，默认 7]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const DATA = path.join(REPO, 'data');

const days = Math.max(1, Number(process.argv[2] ?? 7));
const since = Date.now() - days * 86_400_000;

function pad(v) {
  return String(v).padStart(2, '0');
}
function dayLabel(date) {
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/** 读 JSON 文件（容错） */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 读仓库根的 .env（不引 dotenv，就解析 KEY=VALUE） */
function readDotEnv() {
  const out = {};
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(REPO, '.env'), 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    const key = t.slice(0, i).trim();
    const value = t.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    if (key) out[key] = value;
  }
  return out;
}

/** 扫目录下按月分片的 jsonl（journal-YYYY-MM.jsonl） */
function readJsonlFiles(dir) {
  let out = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try {
          out.push(JSON.parse(t));
        } catch {
          /* 坏行跳过 */
        }
      }
    }
  } catch {
    /* 目录不存在 */
  }
  return out;
}

const report = [];
report.push(`【这周她厚了没有】最近 ${days} 天`);

// ── 1. 日记 ──
{
  const journal = readJsonlFiles(path.join(DATA, 'journal'));
  const recent = journal.filter((e) => new Date(e.time ?? 0).getTime() >= since);
  report.push('', `1. 日记：写了 ${recent.length} 篇`);
  for (const e of recent.slice(-3)) {
    report.push(`   - [${dayLabel(new Date(e.time))}] ${String(e.content ?? '').slice(0, 60)}`);
  }
}

// ── 2. 待办完成 ──
{
  const todo = readJson(path.join(DATA, 'todo.json'));
  const done = (Array.isArray(todo) ? todo : []).filter(
    (item) => item?.status === 'done' && Number(item.doneAt ?? 0) >= since,
  );
  const open = (Array.isArray(todo) ? todo : []).filter((item) => item?.status === 'open');
  report.push('', `2. 待办：完成了 ${done.length} 件，还惦记着 ${open.length} 件`);
  for (const item of done.slice(-3)) report.push(`   - 完成：${item.title}`);
}

// ── 3. 账本 ──
{
  const ledger = readJsonlFiles(path.join(DATA, 'money')).filter((e) => Number(e.at ?? 0) >= since);
  if (ledger.length > 0) {
    const income = ledger.filter((e) => e.kind === 'income').reduce((s, e) => s + (e.amountFen ?? 0), 0);
    const expense = ledger.filter((e) => e.kind === 'expense').reduce((s, e) => s + (e.amountFen ?? 0), 0);
    const state = readJson(path.join(DATA, 'money', 'state.json'));
    report.push('', `3. 账本：收入 ${(income / 100).toFixed(1)} 元 / 花 ${(expense / 100).toFixed(1)} 元`);
    if (state?.balanceFen !== undefined) {
      report.push(`   当前余额：${(state.balanceFen / 100).toFixed(1)} 元`);
    }
    if (state?.goal) {
      const gap = state.goal.priceFen - (state.balanceFen ?? 0);
      report.push(`   攒钱目标：${state.goal.item}（还差 ${Math.max(0, gap / 100).toFixed(1)} 元）`);
    }
  } else {
    report.push('', '3. 账本：这周没有流水');
  }
}

// ── 4. 心情 ──
{
  const moodFiles = ['data/persona/mood-state.json', 'data/mood.json', 'data/persona/mood.json'];
  let mood = null;
  for (const rel of moodFiles) {
    const m = readJson(path.join(REPO, rel));
    if (m && typeof m === 'object') {
      mood = m;
      break;
    }
  }
  if (mood) {
    const parts = [];
    if (typeof mood.energy === 'number') parts.push(`活力 ${Math.round(mood.energy)}`);
    if (typeof mood.valence === 'number') parts.push(`心情 ${mood.valence >= 0 ? '+' : ''}${Math.round(mood.valence)}`);
    if (mood.sulk) parts.push(`闷气 ${Math.round(mood.sulk)}`);
    if (mood.distress) parts.push(`难受 ${Math.round(mood.distress)}`);
    report.push('', `4. 心情：${parts.join(' / ') || '（没读到数值）'}`);
  } else {
    report.push('', '4. 心情：没读到 mood 状态文件');
  }
}

// ── 5. 记忆与对话（Mongo，读不到就跳过） ──
{
  // 和 xi-memory 同一套配置：.env → 环境变量 → 默认
  const env = readDotEnv();
  const uri = env.MONGODB_URI || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
  const dbName = env.MONGODB_DB || process.env.MONGODB_DB || 'qq_bot';
  try {
    const { MongoClient } = await import('mongodb');
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
    await client.connect();
    const db = client.db(dbName);
    const sinceDate = new Date(since);
    const filter = { createdAt: { $gte: sinceDate } };

    const [memCount, msgCount, byType] = await Promise.all([
      db.collection('memories').countDocuments(filter).catch(() => 0),
      db.collection('messages').countDocuments(filter).catch(() => 0),
      db
        .collection('memories')
        .aggregate([{ $match: filter }, { $group: { _id: '$type', count: { $sum: 1 } } }, { $sort: { count: -1 } }])
        .toArray()
        .catch(() => []),
    ]);

    const TYPE_LABELS = {
      profile: '身份',
      preference: '偏好',
      fact: '事实',
      plan: '计划',
      event: '事件',
      followup: '待跟进',
      opinion: '看法',
    };
    const typeText = byType
      .map((t) => `${TYPE_LABELS[t._id] ?? t._id ?? '其他'} ${t.count}`)
      .join(' / ');

    report.push(
      '',
      `5. 记忆：新记了 ${memCount} 条${typeText ? `（${typeText}）` : ''}；对话 ${msgCount} 条`,
    );
    await client.close();
  } catch (error) {
    report.push('', `5. 记忆：读不到（${String(error?.message ?? error).slice(0, 60)}）`);
  }
}

console.log(report.join('\n'));
