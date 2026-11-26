/**
 * 清理 xi-proactive 堆出来的空闲会话。
 *
 * 背景（20261102）：`runRound` 每 45 秒跑一轮、每轮都 `createAgent`，
 * dsh 的会话列表里就每 45 秒多一条「未命名」。修好代码后（一段只建一次），
 * 已经堆出来的那些用这个脚本清掉。
 *
 * **只删 `private:<qq>:<时间戳>` 这种**（proactive 造的），
 * 用户的 `session-<uuid>` 和真实的 `private:<qq>`（私聊）一个不碰。
 *
 * **不是真删**：先拷到 `data/trash/sessions-<时间>/` 再删原目录，
 * 万一以后想翻她某天自己待着时说了什么，还能找回来。
 *
 * 用法：
 *   node xi-plugins/tools/clean-sessions.mjs              # 干跑，只列出来（默认）
 *   node xi-plugins/tools/clean-sessions.mjs --yes        # 真清（先移进 trash）
 *   node xi-plugins/tools/clean-sessions.mjs --keep 2     # 每个工作区保留最新 2 个
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');

const args = process.argv.slice(2);
const dryRun = !args.includes('--yes');
const keepIdx = args.indexOf('--keep');
const keep = keepIdx >= 0 ? Math.max(0, Number(args[keepIdx + 1] ?? 1)) : 1;

/** 软删目的地：按时间戳分文件夹，一次清理一批 */
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const TRASH = path.join(REPO, 'data', 'trash', `sessions-${stamp}`);

const SESSIONS = path.join(os.homedir(), '.dsh', 'sessions');
const PROJCACHE = path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions');

/** proactive 造的会话名：`private:<qq>:<时间戳>`，dsh 把冒号转义成 `~003A` */
const isProactiveSession = (name) => /^private~003A\d+~003A\d+$/.test(name);

const listDirs = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
};

console.log(`模式：${dryRun ? '干跑（只列不删，加 --yes 才真删）' : '真删'}`);
console.log(`每个工作区保留最新 ${keep} 个\n`);

let totalFound = 0;
let totalRemoved = 0;

for (const ws of listDirs(SESSIONS)) {
  const wsDir = path.join(SESSIONS, ws.name);
  const targets = listDirs(wsDir)
    .filter((e) => isProactiveSession(e.name))
    .map((e) => ({ name: e.name, dir: path.join(wsDir, e.name), at: fs.statSync(path.join(wsDir, e.name)).mtimeMs }))
    .sort((a, b) => b.at - a.at); // 新的在前

  if (targets.length === 0) continue;

  totalFound += targets.length;
  const remove = targets.slice(keep);
  console.log(`【${ws.name}】找到 ${targets.length} 个空闲会话，删 ${remove.length} 个`);

  for (const target of remove) {
    const when = new Date(target.at).toLocaleString('zh-CN', { hour12: false });
    if (dryRun) {
      console.log(`   · ${target.name}  (${when})`);
      continue;
    }
    try {
      // 软删：先拷到 trash（跨盘不能 rename），再删原目录
      const dest = path.join(TRASH, ws.name, target.name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.cpSync(target.dir, dest, { recursive: true });
      fs.rmSync(target.dir, { recursive: true, force: true });
      // 顺手清投影缓存（不然用量统计里还留着）
      const cache = path.join(PROJCACHE, `${target.name}.json`);
      if (fs.existsSync(cache)) fs.rmSync(cache, { force: true });
      totalRemoved += 1;
    } catch (error) {
      console.log(`   ❌ ${target.name}：${String(error?.message ?? error).slice(0, 80)}`);
    }
  }
}

console.log('');
if (totalFound === 0) {
  console.log('✅ 没找到空闲会话（要么已经清完了，要么这次跑的是修好的版本）');
} else if (dryRun) {
  console.log(`共 ${totalFound} 个，准备删 ${totalFound - keep * (totalFound > 0 ? 1 : 0)} 个左右。`);
  console.log('确认无误后加 --yes 真删：');
  console.log('  node xi-plugins/tools/clean-sessions.mjs --yes');
} else {
  console.log(`✅ 清掉 ${totalRemoved} 个`);
  if (totalRemoved > 0) {
    console.log(`   原件都在：${path.relative(REPO, TRASH)}（想翻某天的记录去这里找）`);
    console.log('   确认不需要了就把这个文件夹删掉。');
  }
}
