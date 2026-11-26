// @ts-check
/**
 * 切换前预检（6.8 里能机器做的那几步）+ 迁移指纹
 *
 * 为什么单独写一个：6.8 那十条有几步是「人手动做」，但第 1/2/3 步和「切完数字对不对」
 * 完全可以脚本化。切主那晚手忙脚乱，最怕漏掉一条——让脚本按顺序问一遍。
 *
 * 只读：除了 `--save` 往 `data/tmp/preflight/` 写一份指纹 JSON，不碰任何真实数据。
 *
 * 用法：
 *   node xi-plugins/tools/preflight.mjs              人话报告（只读）
 *   node xi-plugins/tools/preflight.mjs --json       机器可读
 *   node xi-plugins/tools/preflight.mjs --save       存一份指纹（切主前后各跑一次，再用 --diff 比）
 *   node xi-plugins/tools/preflight.mjs --diff <file>  和存下来的那份比
 *
 * 退出码：0 全绿 / 1 有 ❌ / 2 参数错（和 doctor 一致）
 */
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MongoClient } from 'mongodb';

import { loadConfig, originOf, resolveMemory } from './lib/xi-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const DATA = path.join(REPO, 'data');
const OUT_DIR = path.join(DATA, 'tmp', 'preflight');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const save = args.includes('--save');
const diffAt = args.indexOf('--diff');
const diffFile = diffAt >= 0 ? args[diffAt + 1] : '';
if (diffAt >= 0 && !diffFile) {
  console.error('--diff 要跟一个之前 --save 出来的文件');
  process.exit(2);
}
const unknown = args.filter((a, i) => !['--json', '--save', '--diff'].includes(a) && !(diffAt >= 0 && i === diffAt + 1));
if (unknown.length > 0) {
  console.error(`未知参数：${unknown.join(' ')}`);
  process.exit(2);
}

const PROFILE = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh', 'profiles', 'desktop');

/** 配置读法和 doctor 一致：插件默认 < bundle patch < profile patch < .env */
const loaded = loadConfig({ repo: REPO, profileDir: PROFILE });
const memory = resolveMemory(loaded);
const cfgOf = (/** @type {string} */ id) => loaded.configs.get(id) ?? {};

/** @typedef {'ok'|'warn'|'fail'} Status */
/** @type {{id:string,label:string,status:Status,now:string,fix?:string}[]} */
const checks = [];
const add = (id, label, status, now, fix) => checks.push({ id, label, status, now, ...(fix ? { fix } : {}) });

/* ───────────── 1. 工作区干净（6.8 第 1 步） ───────────── */
{
  try {
    const dirty = execSync('git status --porcelain', { cwd: REPO, encoding: 'utf8' }).trim();
    if (!dirty) add('git', '工作区干净', 'ok', '没有未提交改动');
    else {
      const lines = dirty.split('\n');
      add('git', '工作区干净', 'warn', `${lines.length} 个改动未提交（切主前要先落盘 / 打 tag）`, 'git add -A && git commit');
    }
  } catch (error) {
    add('git', '工作区干净', 'fail', `读不出来：${String(error)}`);
  }
}

/* ───────────── 2. 备份（6.8 第 2 步） ───────────── */
{
  const dir = path.join(DATA, 'backups');
  const stamps = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^\d{8}-\d{6}$/.test(n)).sort() : [];
  if (stamps.length === 0) {
    add('backup', 'data 备份', 'fail', '一份备份都没有', '先跑一次备份（data 备份是切主的前提）');
  } else {
    const latest = stamps.at(-1);
    const at = Date.parse(`${latest.slice(0, 4)}-${latest.slice(4, 6)}-${latest.slice(6, 8)}T${latest.slice(9, 11)}:${latest.slice(11, 13)}:${latest.slice(13, 15)}`);
    const hours = (Date.now() - at) / 3_600_000;
    const label = `${latest}（${Math.round(hours)} 小时前，共 ${stamps.length} 份）`;
    add('backup', 'data 备份', hours <= 24 ? 'ok' : 'warn', label, '切主前当天再备一次');
  }
}

/* ───────────── 3. Mongo 与指纹 ───────────── */
/** @type {Record<string, any>} */
const fingerprint = {};
{
  const uri = String(memory?.uri ?? 'mongodb://127.0.0.1:27017');
  const dbName = String(memory?.dbName ?? 'qq_bot');
  fingerprint.mongoUri = uri;
  fingerprint.dbName = dbName;
  try {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 4000 });
    await client.connect();
    const db = client.db(dbName);
    fingerprint.messages = await db.collection('messages').countDocuments();
    fingerprint.memories = await db.collection('memories').countDocuments();
    add('mongo', 'Mongo 计数', 'ok', `${dbName}：messages=${fingerprint.messages} / memories=${fingerprint.memories}`);
    await client.close();
  } catch (error) {
    add('mongo', 'Mongo 计数', 'fail', `连不上（${String(error?.message ?? error)}）`, '切主前 Mongo 必须在线');
  }
}

/* ───────────── 4. 她的真实档指纹（切主前后要比） ───────────── */
{
  const countLines = (file) => {
    try {
      return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).length;
    } catch {
      return 0;
    }
  };
  const month = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  })();

  const journalFiles = [
    path.join(DATA, 'journal', `journal-${month}.jsonl`),
    path.join(DATA, `journal-${month}.jsonl`),
  ];
  fingerprint.journalLines = journalFiles.reduce((sum, f) => sum + countLines(f), 0);
  fingerprint.journalFile = journalFiles.find((f) => fs.existsSync(f)) ?? '';

  fingerprint.experienceLines = countLines(path.join(DATA, 'experience', `${month}.jsonl`));

  const moodFile = path.join(DATA, 'persona', 'mood.json');
  if (fs.existsSync(moodFile)) {
    const text = fs.readFileSync(moodFile);
    fingerprint.moodSha = crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
    add('fingerprint', '她的真实档指纹', 'ok', `日记 ${fingerprint.journalLines} 行 / 经历 ${fingerprint.experienceLines} 行 / mood ${fingerprint.moodSha}`);
  } else {
    add('fingerprint', '她的真实档指纹', 'warn', '没有 data/persona/mood.json（还没跑过心情？）');
  }

  const sessionsDir = path.join(os.homedir(), '.dsh', 'sessions');
  fingerprint.sessionFiles = fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir, { recursive: true }).length : 0;

  const sizeOf = (dir) => {
    let sum = 0;
    const walk = (p) => {
      let entries = [];
      try {
        entries = fs.readdirSync(p, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(p, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          try {
            sum += fs.statSync(full).size;
          } catch {
            /* 读不到不算 */
          }
        }
      }
    };
    walk(dir);
    return sum;
  };
  fingerprint.dataMb = Math.round((sizeOf(DATA) / 1024 / 1024) * 10) / 10;
}

/* ───────────── 5. profile 装配（6.8 第 6/7 步的前置） ───────────── */
{
  const plugins = path.join(REPO, 'xi-plugins');
  /** 退役插件不要求接线（与 selfcheck 的 RETIRED 一致：它们是留在仓库里当对照的，不加载） */
  const RETIRED = new Set(['xi-proactive']);
  const wanted = fs.existsSync(plugins)
    ? fs
        .readdirSync(plugins, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('xi-'))
        .map((d) => d.name)
        .filter((name) => !RETIRED.has(name))
    : [];
  const modules = path.join(PROFILE, 'node_modules');
  /** 指到别处 = 真错；没有链接 = 只是没建，bundle patch 里的相对名仍能加载（20261106 实测 xi-live2d） */
  const wrong = [];
  const missing = [];
  for (const name of wanted) {
    const target = path.join(plugins, name);
    const link = path.join(modules, name);
    let real = '';
    try {
      real = fs.readlinkSync(link);
    } catch {
      missing.push(name);
      continue;
    }
    if (path.resolve(real).toLowerCase() !== path.resolve(target).toLowerCase()) wrong.push(`${name}（指到别处）`);
  }
  if (wrong.length === 0 && missing.length === 0) {
    add('profile', 'profile 插件接线', 'ok', `${wanted.length} 个 xi-* 都指向本仓库`);
  } else if (wrong.length > 0) {
    add(
      'profile',
      'profile 插件接线',
      'fail',
      `${wrong.length} 个指错：${wrong.slice(0, 4).join('、')}${wrong.length > 4 ? '…' : ''}`,
      'node xi-plugins/tools/link-profile.mjs',
    );
  } else {
    // 缺链接不算坏：bundle patch 里的插件名按 patch 文件旁边解析，没 junction 也能加载。
    // 判定「到底有没有加载」看 `plugin_manager list_plugins` 的 fiberPhase，不看这个检查。
    add(
      'profile',
      'profile 插件接线',
      'warn',
      `${missing.length} 个没建 junction（bundle 相对解析仍能加载）：${missing.slice(0, 4).join('、')}`,
      '需要时：node xi-plugins/tools/link-profile.mjs',
    );
  }
}

/* ───────────── 6. 开关口径（切主那晚必须对） ───────────── */
{
  const dryRun = cfgOf('xi-core').dryRun !== false;
  const writeEnabled = memory?.writeEnabled === true;
  const docEnabled = cfgOf('xi-doc').enabled;
  const webSearch = cfgOf('tool-web')?.search;
  const emergency = cfgOf('xi-dialog').emergencyCompact;
  /** 这个值是哪一层给的（20261105：读错层害人，标出来） */
  const from = (/** @type {string} */ id, /** @type {string} */ field) => `来自${originOf(loaded, id, field)}`;

  add('dryRun', 'dry-run（切前应 true / 切后关）', dryRun === true ? 'ok' : 'warn', `dryRun=${String(dryRun)}（${from('xi-core', 'dryRun')}）`);
  add('writeEnabled', '记忆写回', writeEnabled === true ? 'ok' : 'warn', `writeEnabled=${String(writeEnabled)}（${from('xi-memory', 'writeEnabled')}）`, '切主前打开');
  add('docEnabled', '文档读取', docEnabled === false ? 'warn' : 'ok', `xi-doc.enabled=${String(docEnabled)}（${from('xi-doc', 'enabled')}）`);
  if (webSearch !== undefined) {
    add('webSearch', '宿主自带 web 搜索（应为 false）', webSearch === false ? 'ok' : 'warn', `tool-web.search=${String(webSearch)}（${from('tool-web', 'search')}）`);
  }
  // 20261105 橘子拍板：群里不画图（与旧栈默认一致）。preset 是从 .env 生成的，容易被带成 true。
  const imageGroup = cfgOf('xi-image').groupEnabled === true;
  add(
    'imageGroup',
    '群里画图（应为 false）',
    imageGroup ? 'warn' : 'ok',
    `xi-image.groupEnabled=${String(imageGroup)}（${from('xi-image', 'groupEnabled')}）`,
    'preset 由 .env 生成，别让它被带成 true',
  );
  add(
    'emergency',
    '兜底压缩（切主那晚开）',
    emergency === true ? 'ok' : 'warn',
    `xi-dialog.emergencyCompact=${emergency === undefined ? '未配（默认 false）' : String(emergency)}（${from('xi-dialog', 'emergencyCompact')}）`,
    '切主那晚在 xi-dialog 面板打开',
  );

  fingerprint.flags = { dryRun, writeEnabled, docEnabled, webSearch, emergency, imageGroup };
}

/* ───────────── 7. .env（旧栈 / 生成器用） ───────────── */
{
  const envFile = path.join(REPO, '.env');
  if (!fs.existsSync(envFile)) {
    add('env', '.env', 'warn', '没有 .env（新栈配置走 profile patch，不受影响；旧栈与生成器要它）', '从旧机拷 .env 或跳过');
  } else {
    const text = fs.readFileSync(envFile, 'utf8');
    const keys = ['PHONE_ENABLED', 'COMFYUI_AUTOSTART', 'DOC_READ_ENABLED', 'SELF_ACTIVITY_ENABLED'];
    const missing = keys.filter((k) => !new RegExp(`^\\s*${k}\\s*=`, 'm').test(text));
    add('env', '.env', missing.length === 0 ? 'ok' : 'warn', missing.length === 0 ? '关键键都在' : `缺：${missing.join('、')}`);
  }
}

/* ───────────── 输出 ───────────── */
if (save) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(OUT_DIR, `fingerprint-${stamp}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), repo: REPO, profile: PROFILE, fingerprint }, null, 2)}\n`, 'utf8');
  if (!asJson) console.log(`指纹已存：${path.relative(REPO, file)}`);
}

const fails = checks.filter((c) => c.status === 'fail');
const warns = checks.filter((c) => c.status === 'warn');

if (diffFile) {
  try {
    const before = JSON.parse(fs.readFileSync(diffFile, 'utf8')).fingerprint ?? {};
    const keys = ['messages', 'memories', 'journalLines', 'experienceLines', 'sessionFiles', 'dataMb'];
    const rows = keys.map((k) => ({ k, before: before[k], after: fingerprint[k] }));
    if (asJson) console.log(JSON.stringify({ diff: rows }, null, 2));
    else {
      console.log(`和 ${path.basename(diffFile)} 比：`);
      for (const row of rows) console.log(`  ${row.k.padEnd(16)} ${String(row.before).padStart(8)} → ${String(row.after).padStart(8)}`);
      if (before.moodSha && fingerprint.moodSha) console.log(`  mood 指纹变化：${before.moodSha === fingerprint.moodSha ? '没变' : '变了（她有新心情）'}`);
    }
  } catch (error) {
    console.error(`读 ${diffFile} 失败：${String(error)}`);
    process.exit(2);
  }
}

if (asJson) {
  console.log(JSON.stringify({ checks, fingerprint }, null, 2));
} else if (!diffFile) {
  console.log(`【切主预检】${new Date().toLocaleString('zh-CN')}｜仓库 ${path.basename(REPO)}｜profile ${path.basename(PROFILE)}`);
  for (const c of checks) {
    const mark = c.status === 'ok' ? '✅' : c.status === 'warn' ? '⚠' : '❌';
    console.log(`${mark} ${c.label.padEnd(24)} ${c.now}${c.fix ? `　→ ${c.fix}` : ''}`);
  }
  console.log(`\n合计：✅ ${checks.length - fails.length - warns.length} ｜ ⚠ ${warns.length} ｜ ❌ ${fails.length}`);
  if (fails.length > 0) console.log('有 ❌ 就不许往下走（6.8 第 3 步的规矩）。');
}

process.exit(fails.length > 0 ? 1 : 0);