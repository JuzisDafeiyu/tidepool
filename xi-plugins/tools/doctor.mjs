// @ts-check
/**
 * xi doctor —— 汐的地基只读体检。
 *
 * 为什么要有它：Mongo / 索引 / 归属 / 嵌入 / 写开关 任何一处不对，现在的表现都是
 * 「她好像有点呆」，而不是报错。日志里只有一行 warn，翻不到就等于没有。
 *
 * 三条硬规矩：
 *   1. **只读**：绝不建索引、写库、发消息、改配置（唯一写动作是 data/ 可写性探测）；
 *   2. **不猜**：每项都标出来源（插件 patch / .env / 默认值），不一致本身就是一条检查项；
 *   3. **能跑在 dsh 没起的时候**：所以是脚本，不是插件工具。
 *
 * 用法：
 *   node xi-plugins/tools/doctor.mjs          人话报告
 *   node xi-plugins/tools/doctor.mjs --json   机器可读（给以后接 UI 用）
 *   node xi-plugins/tools/doctor.mjs --net    额外做一次 TCP 探活（不建 WS 连接）
 *
 * 退出码：0 全绿 / 1 有 ❌ / 2 参数错误
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { compareIndexes, EXPECTED_INDEXES } from '../xi-memory/lib/indexes.js';
import { loadConfig, resolveMemory } from './lib/xi-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const DATA = path.join(REPO, 'data');
const PROFILE = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh', 'profiles', 'desktop');

const args = process.argv.slice(2);
for (const arg of args) {
  if (!['--json', '--net', '--help'].includes(arg)) {
    console.error(`未知参数：${arg}`);
    process.exit(2);
  }
}
const asJson = args.includes('--json');
const doNet = args.includes('--net');

const loaded = loadConfig({ repo: REPO, profileDir: PROFILE });
const env = loaded.env;
const cfgOf = (/** @type {string} */ id) => loaded.configs.get(id) ?? {};
const memory = resolveMemory(loaded);

/* ────────────────────────── 结果收集 ────────────────────────── */

/** @typedef {'ok' | 'warn' | 'fail'} Status */
/** @typedef {{ id: string, label: string, status: Status, now: string, expect?: string, fix?: string }} Check */

/** @type {Check[]} */
const checks = [];
/** @param {Check} check */
const add = (check) => checks.push(check);
const ok = (id, label, now) => add({ id, label, status: 'ok', now });
const warn = (id, label, now, fix) => add({ id, label, status: 'warn', now, fix });
const fail = (id, label, now, expect, fix) => add({ id, label, status: 'fail', now, expect, fix });

/* ────────────────────────── 显示宽度 ────────────────────────── */

/** 中文按 2 列，供表格对齐 */
function width(text) {
  let n = 0;
  for (const ch of text) n += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return n;
}
/** @param {string} text @param {number} target */
function pad(text, target) {
  return text + ' '.repeat(Math.max(0, target - width(text)));
}

/* ────────────────────────── 1. 路径 ────────────────────────── */
{
  const okRepo = fs.existsSync(path.join(REPO, 'xi-plugins'));
  const okData = fs.existsSync(DATA);
  if (okRepo && okData) ok('paths', '仓库根 / 数据根', `${REPO}｜data/ 在`);
  else fail('paths', '仓库根 / 数据根', `${REPO}｜data 存在=${okData}`, '两目录都在', '确认克隆路径与 data/');
}

/* ────────────────────────── 2. 配置来源 ────────────────────────── */
{
  const hasProfile = fs.existsSync(path.join(PROFILE, 'cordis.patch.yml'));
  if (hasProfile) ok('config', '配置来源', loaded.sources.join(' + ') || '默认值');
  else warn('config', '配置来源', loaded.sources.join(' + ') || '只有默认值', `确认 ${PROFILE} 存在`);
}

/* ────────────────────────── 3. 连接参数 ────────────────────────── */
const mongoUri = memory.mongoUri;
const dbName = memory.dbName;
const ownerId = memory.ownerId;
const writeEnabled = memory.writeEnabled;
const digestEnabled = memory.digestEnabled;
const extractEvery = memory.extractEvery;
const coreCfg = cfgOf('xi-core');
const dryRun = coreCfg.dryRun !== false;
const wsUrl = String(cfgOf('xi-onebot').wsUrl ?? '').trim() || env.ONEBOT_WS_URL || '';

{
  const parts = [`库=${dbName}`, `ownerId=${ownerId || '（空）'}`];
  if (ownerId) ok('owner', '记忆归属', parts.join('｜'));
  else fail('owner', '记忆归属', parts.join('｜'), 'ownerId 非空', '在插件页给 xi-memory 填 ownerId（或 patch 里写）');
}

/* 3.5 她能找到你：主动消息 / 报失败都发给 xi-core.ownerQq */
{
  const coreOwner = Number(String(cfgOf('xi-core').ownerQq ?? '').trim() || env.OWNER_QQ || 0) || 0;
  if (coreOwner <= 0) {
    fail(
      'owner-route',
      '她能找到你',
      'xi-core.ownerQq 空',
      '一个能收消息的 QQ',
      '在插件页给 xi-core 填 ownerQq（主动消息 / 报失败都靠它）',
    );
  } else if (ownerId && String(coreOwner) !== String(ownerId)) {
    fail('owner-route', '她能找到你', `xi-core.ownerQq=${coreOwner} ≠ xi-memory.ownerId=${ownerId}`, '两处一致', '以同一个 QQ 为准，别一处一个');
  } else {
    ok('owner-route', '她能找到你', `ownerQq=${coreOwner}`);
  }
}

/* ────────────────────────── 4. 配置一致性 ────────────────────────── */
{
  /** @type {string[]} */
  const conflicts = [];
  if (env.OWNER_QQ && memory.config.ownerId && String(env.OWNER_QQ) !== String(memory.config.ownerId)) {
    conflicts.push(`.env OWNER_QQ=${env.OWNER_QQ} ≠ 插件 ownerId=${memory.config.ownerId}`);
  }
  if (conflicts.length === 0) ok('config-conflict', '配置冲突', '未发现');
  else fail('config-conflict', '配置冲突', conflicts.join('；'), '同一键只有一个值', '以插件配置为准，清掉 .env 里的旧值');
}

/* ────────────────────────── Mongo：5~10 ────────────────────────── */
/** @type {import('mongodb').MongoClient | null} */
let client = null;
try {
  client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  await client.connect();
  const db = client.db(dbName);
  await db.command({ ping: 1 });
  ok('mongo', 'Mongo 连接', `${dbName}（${mongoUri.replace(/\/\/.*@/, '//')}）`);

  const collections = (await db.listCollections().toArray()).map((item) => item.name);
  const hasMessages = collections.includes('messages');
  const hasMemories = collections.includes('memories');
  if (hasMessages && hasMemories) ok('collections', '集合', 'messages / memories 都在');
  else fail('collections', '集合', `缺 ${[!hasMessages && 'messages', !hasMemories && 'memories'].filter(Boolean).join(' / ')}`, '两集合存在', '先让对话写一次，或跑 seed-test');

  const [msgCount, memCount] = await Promise.all([
    hasMessages ? db.collection('messages').countDocuments() : Promise.resolve(0),
    hasMemories ? db.collection('memories').countDocuments() : Promise.resolve(0),
  ]);
  if (msgCount > 0 || memCount > 0) ok('counts', '数据量', `messages=${msgCount} memories=${memCount}`);
  else warn('counts', '数据量', '两集合都空（测试机正常）', '想验证记忆链：node xi-plugins/tools/seed-test.mjs --db=qq_bot_test');

  /*
   * 归属分布只看「记忆条目」。
   * 经历层（`recordType: 'experience'`）的归属**本来就是 `'self'`**（`xi-memory/lib/records.js` 的
   * `EXPERIENCE_OWNER`），跟橘子的 QQ 号不是一个维度。20261117 真机跑 doctor 被它误报成
   * 「混入了别的 owner → 不要自动改库」，其实库里干干净净：448 条记忆全是 100000001，1 条经历是 self。
   */
  /** @type {Array<{ _id: unknown, n: number }>} */
  const owners = /** @type {any} */ (
    hasMemories
      ? await db
          .collection('memories')
          .aggregate([
            { $match: { recordType: { $ne: 'experience' } } },
            { $group: { _id: '$ownerId', n: { $sum: 1 } } },
            { $sort: { n: -1 } },
            { $limit: 5 },
          ])
          .toArray()
      : []
  );
  const expCount = hasMemories ? await db.collection('memories').countDocuments({ recordType: 'experience' }) : 0;
  const expNote = expCount > 0 ? `｜经历 ${expCount} 条（归属 self，正常）` : '';
  const ownerNames = owners.map((item) => String(item._id ?? '（空）'));
  if (owners.length === 0) {
    warn('owner-dist', '归属分布', `暂无记忆条目（测试机正常）${expNote}`);
  } else if (ownerNames.length > 1) {
    fail('owner-dist', '归属分布', `${ownerNames.map((name, i) => `${name}:${owners[i].n}`).join('｜')}${expNote}`, '只应有一个归属', '确认是否混入了别的 owner；不要自动改库');
  } else if (ownerId && ownerNames[0] !== ownerId) {
    fail('owner-dist', '归属分布', `库内=${ownerNames[0]}，配置=${ownerId}${expNote}`, '两者一致', '把 xi-memory.ownerId 改成库里的值（数据不动）');
  } else {
    ok('owner-dist', '归属分布', `${ownerNames.map((name, i) => `${name}:${owners[i].n}`).join('｜')}${expNote}`);
  }

  if (hasMessages) {
    const [priv, group] = await Promise.all([
      db.collection('messages').countDocuments({ sessionId: { $regex: '^private:' } }),
      db.collection('messages').countDocuments({ sessionId: { $regex: '^group:' } }),
    ]);
    const other = msgCount - priv - group;
    if (msgCount === 0) warn('sessions', '会话前缀', '暂无消息');
    else ok('sessions', '会话前缀', `private=${priv}｜group=${group}｜其它=${other}`);
  }

  /** @type {Record<string, Array<{ name?: string, unique?: boolean, key?: Record<string, unknown> }>>} */
  const actual = {};
  for (const name of ['messages', 'memories']) {
    if (!collections.includes(name)) continue;
    try {
      actual[name] = await db.collection(name).listIndexes().toArray();
    } catch {
      actual[name] = [];
    }
  }
  const diff = compareIndexes(actual);
  if (diff.missing.length === 0 && diff.notUnique.length === 0) {
    ok('indexes', '索引', `${EXPECTED_INDEXES.length}/${EXPECTED_INDEXES.length}`);
  } else {
    const names = [...diff.missing.map((item) => `${item.collection}.${item.name}`), ...diff.notUnique.map((item) => `${item.collection}.${item.name}（非唯一）`)];
    fail('indexes', '索引', `缺 ${names.length} 条：${names.join('、')}`, `${EXPECTED_INDEXES.length} 条齐全且唯一性正确`, '重启 dsh 让 xi-memory 建；或跑 ensureIndexes');
  }
  if (diff.extra.length > 0) warn('indexes-extra', '多余索引', diff.extra.join('、'), '非必须，可留可删');
} catch (error) {
  fail('mongo', 'Mongo 连接', String(error instanceof Error ? error.message : error), '5 秒内连上', '检查 mongod 是否在跑、连接串是否写错');
} finally {
  if (client) await client.close().catch(() => undefined);
}

/* ────────────────────────── 11. 写通路 ────────────────────────── */
{
  const parts = [`writeEnabled=${writeEnabled}`, `extractEvery=${extractEvery}`, `digestEnabled=${digestEnabled}`, `dryRun=${dryRun}`];
  if (writeEnabled) ok('write', '写通路', parts.join('｜'));
  else warn('write', '写通路', parts.join('｜'), '迁移期预期关闭；切主 / 验记忆链时再开');
}

/* ────────────────────────── 12~13. 嵌入 ────────────────────────── */
{
  // 地址与期望模型都从 .env 读（旧键 MEMORY_EMBED_*），不再硬编码 bge-m3
  const endpoint = String(env.MEMORY_EMBED_BASE_URL || 'http://127.0.0.1:11435').replace(/\/+$/, '');
  const wanted = String(env.MEMORY_EMBED_MODEL || 'BAAI/bge-small-zh-v1.5').trim();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const response = await fetch(`${endpoint}/api/tags`, { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = /** @type {{ models?: Array<{ name?: string }> }} */ (await response.json());
    const models = (data.models ?? []).map((item) => String(item.name ?? ''));
    ok('embed', '嵌入服务', `${endpoint} 可达`);
    // 宽松匹配：服务里可能写全名（BAAI/bge-small-zh-v1.5）也可能带 tag
    const hit = models.some(
      (name) => name.toLowerCase().includes(wanted.toLowerCase()) || wanted.toLowerCase().includes(name.toLowerCase()),
    );
    if (hit) ok('embed-model', '嵌入模型', `${wanted} 在（服务里：${models.slice(0, 3).join(', ')}）`);
    else
      warn(
        'embed-model',
        '嵌入模型',
        `服务里没有 ${wanted}（现有：${models.slice(0, 5).join(', ') || '无'}）`,
        '对齐 MEMORY_EMBED_MODEL 与 scripts/embed/start.cmd 的 EMBED_MODEL',
      );
  } catch (error) {
    fail('embed', '嵌入服务', `${endpoint} 不可达（${String(error instanceof Error ? error.message : error)}）`, '本地嵌入服务在跑', 'node xi-plugins/tools/doctor.mjs 只看不拉；起服务见 scripts/embed/start.cmd（宿主会自动拉起）');
  }
}

/* ────────────────────────── 14. 接入 ────────────────────────── */
{
  if (!wsUrl) {
    if (dryRun) ok('onebot', 'QQ 接入', 'wsUrl 空、dryRun=true（干跑期正常）');
    else warn('onebot', 'QQ 接入', 'wsUrl 空，但 dryRun=false', '要么配 wsUrl，要么改回 dryRun=true');
  } else {
    ok('onebot', 'QQ 接入', `wsUrl=${wsUrl.replace(/access_token=[^&]+/, 'access_token=***')}`);
    if (doNet) {
      const port = Number(new URL(wsUrl.replace(/^ws/, 'http')).port || 80);
      const host = new URL(wsUrl.replace(/^ws/, 'http')).hostname;
      const reachable = await new Promise((resolve) => {
        const socket = net.connect({ host, port });
        socket.setTimeout(1200);
        socket.once('connect', () => {
          socket.destroy();
          resolve(true);
        });
        socket.once('error', () => resolve(false));
        socket.once('timeout', () => {
          socket.destroy();
          resolve(false);
        });
      });
      if (reachable) ok('onebot-net', '协议端端口', `${host}:${port} 可连`);
      else warn('onebot-net', '协议端端口', `${host}:${port} 连不上`, '检查协议端是否启动');
    }
  }
}

/* ────────────────────────── 15~16. 备份 ────────────────────────── */
{
  const dir = path.join(DATA, 'backups');
  const stamps = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => /^\d{8}-\d{6}$/.test(name)) : [];
  if (stamps.length === 0) warn('backup-data', 'data 备份', '还没有备份', 'node 里跑 backup_now，或等每天 4 点');
  else {
    const latest = stamps.sort().at(-1) ?? '';
    const ageDays = (Date.now() - new Date(`${latest.slice(0, 4)}-${latest.slice(4, 6)}-${latest.slice(6, 8)}T${latest.slice(9, 11)}:${latest.slice(11, 13)}:${latest.slice(13, 15)}`).getTime()) / 86_400_000;
    if (ageDays <= 7) ok('backup-data', 'data 备份', `最新 ${latest}（${stamps.length} 份）`);
    else warn('backup-data', 'data 备份', `最新 ${latest}（${Math.floor(ageDays)} 天前）`, '跑一次备份');
  }

  const dumpRoot = path.join(REPO, 'backup');
  const dumps = fs.existsSync(dumpRoot) ? fs.readdirSync(dumpRoot).filter((name) => name.startsWith('dump-')) : [];
  if (dumps.length > 0) ok('backup-mongo', 'Mongo 备份', `${dumps.length} 份`);
  else warn('backup-mongo', 'Mongo 备份', '没有 dump（测试机可忽略）', '真机前 npm run db:dump');
}

/* ────────────────────────── 17. 人格文案 ────────────────────────── */
{
  const file = path.join(REPO, 'xi-plugins', 'xi-persona-prompt', 'persona.md');
  try {
    const text = fs.readFileSync(file, 'utf8');
    // 这个文件是**模板**：{{BOT_NAME}} 这类占位符是给运行时的 xi-persona-prompt 替换的，
    // 所以「文件里有占位符」是正常的，不能当错——要查的是模板完整性与必需段落在不在。
    const required = ['COMPANION_SYSTEM_PROMPT_TEMPLATE', 'DEFAULT_BOT_APPEARANCE', 'STICKER_SECTION', 'IMAGE_SECTION'];
    const missingParts = required.filter((name) => !text.includes(`---- ${name} ----`));
    const placeholders = [...new Set([...text.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((match) => match[1]))];
    if (missingParts.length > 0) {
      fail('persona', '人格文案', `缺段落：${missingParts.join(', ')}`, '四段齐全', '补回 persona.md 缺失的四段（它是人格真源）');
    } else if (text.length < 8000) {
      warn('persona', '人格文案', `${text.length} 字（偏短）`, '人格模板约 1.1 万字');
    } else {
      ok('persona', '人格文案', `${text.length} 字、四段齐全（${placeholders.length} 个占位符运行时替换）`);
    }
  } catch (error) {
    fail('persona', '人格文案', `读不到 persona.md（${String(error)}）`, '文件存在', '检查 xi-plugins/xi-persona-prompt/persona.md（人格真源）');
  }
}

/* ────────────────────────── 18. 人格源头 ────────────────────────── */
{
  /*
   * C3 之后真源已经搬进 xi-*：人格、提取、摘要、凝练四份都在插件里。
   * 这里检查**插件自己有没有**这些源；旧栈 src/prompts 还在只是迁移期方便对账，
   * 不应该再被当成「源头仍指向旧栈」的警告（20261102 修正）。
   */
  const owned = [
    path.join(REPO, 'xi-plugins', 'xi-persona-prompt', 'persona.md'),
    path.join(REPO, 'xi-plugins', 'xi-memory', 'prompts', 'memory-extract.md'),
    path.join(REPO, 'xi-plugins', 'xi-memory', 'prompts', 'digest.prompt.md'),
    path.join(REPO, 'xi-plugins', 'xi-memory', 'prompts', 'reflection.prompt.md'),
  ];
  const missing = owned.filter((item) => !fs.existsSync(item));
  if (missing.length > 0) {
    fail(
      'persona-source',
      '人格源头',
      `插件里缺 ${missing.length} 份源文本：${missing.map((item) => path.basename(item)).join('、')}`,
      '四份源文本都在 xi-* 自己手里',
      '人格改 xi-persona-prompt/persona.md；其余三份跑 xi-plugins/tools/build-memory-prompt.mjs',
    );
  } else {
    const legacy = [
      path.join(REPO, 'src', 'prompts', 'companion.prompt.ts'),
      path.join(REPO, 'src', 'prompts', 'digest.prompt.ts'),
    ].filter((item) => fs.existsSync(item));
    ok(
      'persona-source',
      '人格源头',
      legacy.length === 0
        ? '四份源文本都在 xi-*（旧栈已无残留）'
        : '四份源文本都在 xi-*（旧栈 src/prompts 还在，仅作迁移期对账）',
    );
  }
}

/* ────────────────────────── 输出 ────────────────────────── */

const statusIcon = { ok: '✅', warn: '⚠', fail: '❌' };
const fails = checks.filter((check) => check.status === 'fail');
const warns = checks.filter((check) => check.status === 'warn');

if (asJson) {
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), repo: REPO, profile: PROFILE, checks }, null, 2));
} else {
  const labelWidth = Math.max(...checks.map((check) => width(check.label))) + 2;
  const line = `【汐的地基】${new Date().toLocaleString('zh-CN', { hour12: false })}`;
  console.log(line);
  for (const check of checks) {
    console.log(`${statusIcon[check.status]} ${pad(check.label, labelWidth)}${check.now}`);
  }
  if (fails.length > 0) {
    console.log('\n要先解决：');
    for (const check of fails) console.log(`  ❌ ${check.label}：${check.expect ?? ''} → ${check.fix ?? ''}`);
  }
  if (warns.length > 0) {
    console.log('\n可以晚点：');
    for (const check of warns) console.log(`  ⚠ ${check.label}：${check.fix ?? check.now}`);
  }
  console.log(`\n合计：✅ ${checks.filter((check) => check.status === 'ok').length} ｜ ⚠ ${warns.length} ｜ ❌ ${fails.length}`);
}

if (args.includes('--help')) {
  console.log('\n用法：node xi-plugins/tools/doctor.mjs [--json] [--net]');
}
process.exit(fails.length > 0 ? 1 : 0);
