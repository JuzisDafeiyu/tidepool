/**
 * 重启后一键检查：她是不是「汐」、插件都起来没、有没有报错。
 *
 * 用法：node xi-plugins/tools/postboot-check.mjs
 *
 * 检查四件事：
 *   1. 最新会话的 agentPreset 是不是 xi（不是的话她还是 standard agent）
 *   2. 各插件的「已就绪 / 已启用」日志在不在
 *   3. 日志里有没有 ERROR / 失败
 *   4. data 下有没有新的痕迹（日记 / 知识 / 用量）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const DATA = path.join(REPO, 'data');
const LOGS = path.join(DATA, 'xi-logs');
const SESSIONS = path.join(os.homedir(), '.dsh', 'sessions');

let problems = 0;
const ok = (m) => console.log(`  ✅ ${m}`);
const bad = (m) => {
  problems += 1;
  console.log(`  ❌ ${m}`);
};
const info = (m) => console.log(`  ·  ${m}`);

// ── 1. 她是不是「汐」 ──
console.log('\n[1] 她是不是「汐」');
{
  /*
   * 主路径：读 profile 的 patch，看 `agent-preset-registry` 的 default 是不是 xi。
   *
   * 为什么用这个而不是解压会话文件：`zlib.zstdDecompressSync` 是 **Node 22+** 才有的，
   * 很多人 PATH 里的 node 是 v14/v18（用户这台是 v14.21.3），解压直接抛
   * `zstdDecompressSync is not a function`（20261102 实测）。
   * 而这个 yml 是纯文本，任何 node 都能读。
   */
  const patchPath = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  let patchText = '';
  try {
    patchText = fs.readFileSync(patchPath, 'utf8');
  } catch {
    /* 读不到就走兜底 */
  }

  const presetMatch = /agent-preset-registry[\s\S]{0,400}?default:\s*['"]?([\w-]+)['"]?/.exec(patchText);
  if (presetMatch) {
    if (presetMatch[1] === 'xi') {
      ok(`默认 preset = xi（她确实是汐）`);
    } else {
      bad(`默认 preset = ${presetMatch[1]}，不是 xi（她会用错人格）`);
    }
  } else if (patchText) {
    info('profile patch 里没找到 agent-preset-registry 的 default（可能用内置默认，那就不是汐）');
  } else {
    info(`读不到 ${patchPath}`);
  }

  // 辅助：抽查最近几个会话的 agentPreset（需要 Node 22+，没有就跳过）
  if (typeof zlib.zstdDecompressSync !== 'function') {
    info(`当前 node v${process.versions.node} 不支持 zstd，跳过会话抽查`);
    info('想看会话明细就用 dsh 自带的 node：');
    info('& "D:\\deepseek\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe" xi-plugins/tools/postboot-check.mjs');
  } else {
    const all = [];
    const walk = (dir, depth) => {
      if (depth > 3) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.name.endsWith('.zstd')) {
          all.push({ file: full, at: fs.statSync(full).mtimeMs });
        }
      }
    };
    walk(SESSIONS, 0);
    all.sort((a, b) => b.at - a.at);

    const recent = all.slice(0, 5);
    if (recent.length === 0) {
      info('还没有任何会话（重启后开一个新对话再看）');
    } else {
      for (const item of recent) {
        let text = '';
        try {
          text = zlib.zstdDecompressSync(fs.readFileSync(item.file)).toString('utf8');
        } catch (error) {
          // 不能静默跳过：dsh 正在写这个会话时文件可能不完整，跳过会让整段看起来"什么都没检查"
          info(
            `${path.basename(path.dirname(item.file))} 读不出来（${String(error?.message ?? error).slice(0, 50)}）`,
          );
          continue;
        }
        const m = /"agentPreset":"([^"]+)"/.exec(text);
        const preset = m ? m[1] : '?';
        const rel = path.relative(SESSIONS, item.file).split(path.sep).slice(0, 2).join('/');
        const when = new Date(item.at).toLocaleString('zh-CN', { hour12: false });
        if (preset === 'xi') ok(`xi  ${rel}（${when}）`);
        else info(`standard  ${rel}（${when}）← 旧会话，不影响`);
      }
    }
  }
}

// ── 2. 插件就绪日志 ──
console.log('\n[2] 插件起来没');
{
  let logText = '';
  try {
    const files = fs
      .readdirSync(LOGS)
      .filter((f) => f.endsWith('.log'))
      .map((f) => ({ f, t: fs.statSync(path.join(LOGS, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (files[0]) logText = fs.readFileSync(path.join(LOGS, files[0].f), 'utf8');
  } catch {
    /* 没日志 */
  }

  if (!logText) {
    info('没找到日志（data/xi-logs 为空）');
  } else {
    /** @type {Array<[string, RegExp]>} */
    const EXPECT = [
      // 日志里实际写的是「xi-core 已加载」+「repoRoot=…」，不是「[xi-core]」也不是中文「仓库根」
      ['xi-core', /xi-core 已加载|repoRoot=/],
      ['xi-memory', /Mongo 已连接|xi-memory 已加载/],
      ['xi-persona', /心情|persona/i],
      ['xi-dialog', /xi-dialog 已加载/],
      ['xi-proactive', /空闲活动已启用|自动备份已启用|待办已就绪|知识库已就绪|日记本已就绪/],
      ['xi-knowledge', /知识库已就绪/],
      ['xi-journal', /日记本已就绪/],
      ['xi-backup', /自动备份已启用/],
      ['xi-cost', /用量采集已启用/],
      ['xi-observe', /错误上报已就绪/],
    ];
    for (const [name, re] of EXPECT) {
      if (re.test(logText)) ok(name);
      else info(`${name}（这次日志里没看到，可能被轮转或还没触发）`);
    }
  }
}

// ── 3. 报错 ──
console.log('\n[3] 有没有报错');
{
  let logText = '';
  try {
    const files = fs
      .readdirSync(LOGS)
      .filter((f) => f.endsWith('.log'))
      .map((f) => ({ f, t: fs.statSync(path.join(LOGS, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (files[0]) logText = fs.readFileSync(path.join(LOGS, files[0].f), 'utf8');
  } catch {
    /* 忽略 */
  }

  // 只看最近 400 行：日志是按天滚动的，重启后同一文件里还有重启前的旧错误
  const recentLines = logText.split('\n').slice(-400);
  const errs = recentLines
    .filter((line) => /\bERROR\b|失败：|注册失败/.test(line))
    .filter((line) => !/已忽略|不影响/.test(line));

  if (errs.length === 0) ok('最近没有 ERROR');
  else {
    console.log(`  ⚠  最近 400 行里有 ${errs.length} 行可疑日志：`);
    for (const line of errs.slice(-6)) console.log(`     ${line.trim().slice(0, 150)}`);
  }
}

// ── 4. 她的痕迹 ──
console.log('\n[4] 她的痕迹');
{
  /**
   * @param {string} dir
   * @param {(name: string) => boolean} [filter]
   * @returns {number}
   */
  const count = (dir, filter = () => true) => {
    let n = 0;
    /**
     * @param {string} d
     * @param {number} depth
     */
    const walk = (d, depth) => {
      if (depth > 4) return;
      let entries = [];
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else if (filter(e.name)) n += 1;
      }
    };
    walk(dir, 0);
    return n;
  };

  const journal = count(path.join(DATA, 'journal'), (n) => n.endsWith('.jsonl'));
  const knowledge = count(path.join(DATA, 'knowledge'), (n) => n.endsWith('.md'));
  const cost = count(path.join(DATA, 'cost'), (n) => n.endsWith('.jsonl'));
  const errors = count(path.join(DATA, 'errors'), (n) => n.endsWith('.jsonl'));
  const backups = (() => {
    try {
      return fs.readdirSync(path.join(DATA, 'backups')).length;
    } catch {
      return 0;
    }
  })();

  info(`日记 ${journal} 个文件 · 知识库 ${knowledge} 篇 · 用量流水 ${cost} 个 · 错误记录 ${errors} 个 · 备份 ${backups} 份`);

  if (journal > 0) ok('她写过日记');
  if (knowledge > 0) ok('她记过自学笔记');
  if (cost === 0) info('用量流水还是空的（第一次采集要等 10 分钟，或让她调 cost_now）');
}

// ── 汇总 ──
console.log(`\n${'='.repeat(46)}`);
if (problems === 0) console.log('✅ 没发现问题');
else console.log(`❌ 发现 ${problems} 个问题（见上面 ❌）`);
console.log('提示：她自己醒要看日志里的「空闲时间：」，需要先闲 10 分钟。');
