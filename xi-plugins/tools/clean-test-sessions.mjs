// @ts-check
/**
 * 清掉测试留下的 dsh 会话（她真实的 `xi-main` / `private:<橘子>` 一律不碰）。
 *
 * 为什么需要：`xi-own-time` 起一段时用 `agents.create({ cwd: repoRoot })`，但 dsh 的会话
 * 是按 **profile 的 workspace** 落的——沙盒把 `XI_REPO_ROOT` 指到 `%TEMP%` 时，会话文件
 * 仍然会出现在仓库 workspace 里（20261104 实测：`self:~003A…` 落在
 * `~/.dsh/sessions/--D-A…robot-robot--/`）。所以每轮沙盒跑完要扫一次。
 *
 * 用法：node xi-plugins/tools/clean-test-sessions.mjs [--minutes 30] [--apply]
 *   默认只列出会删什么；`--apply` 才真删。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const minutesArg = args.indexOf('--minutes');
const minutes = minutesArg >= 0 ? Number(args[minutesArg + 1]) : 30;
const apply = args.includes('--apply');

const root = path.join(os.homedir(), '.dsh', 'sessions');
const since = Date.now() - minutes * 60_000;

/** 只认测试会话：self: / group:555 / private:123456 / :watch:；**绝不碰 xi-main、private:100000001、session-***
 *  （`session-*` 里有一条就是这个 GUI 对话自己，删了就没了——20261104 试跑时踩到过） */
function isTestSession(name) {
  const plain = name.replace(/~003A/g, ':');
  if (plain === 'xi-main' || plain.startsWith('private:100000001')) return false;
  if (plain.startsWith('self:')) return true;
  if (plain.startsWith('group:555')) return true;
  if (plain.startsWith('private:123456') || plain.includes(':watch:')) return true;
  return false;
}

let found = 0;
let removed = 0;
for (const workspace of fs.existsSync(root) ? fs.readdirSync(root) : []) {
  const wsPath = path.join(root, workspace);
  let entries;
  try {
    entries = fs.readdirSync(wsPath, { withFileTypes: true });
  } catch {
    continue;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!isTestSession(entry.name)) continue;
    const full = path.join(wsPath, entry.name);
    let mtime = 0;
    try {
      mtime = fs.statSync(full).mtimeMs;
      // 目录本身 mtime 可能不准，往里看一眼最新的文件
      for (const file of fs.readdirSync(full)) {
        try {
          mtime = Math.max(mtime, fs.statSync(path.join(full, file)).mtimeMs);
        } catch {
          /* 忽略 */
        }
      }
    } catch {
      continue;
    }
    if (mtime < since) continue;
    found += 1;
    const age = Math.round((Date.now() - mtime) / 60_000);
    console.log(`${apply ? '删' : '会删'}：${workspace}/${entry.name}（${age} 分钟前）`);
    if (apply) {
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    }
  }
}

console.log(`\n最近 ${minutes} 分钟内的测试会话共 ${found} 个${apply ? `，已删 ${removed} 个` : '（加 --apply 才真删）'}`);
console.log('她真实的 `xi-main` 和 `private:100000001` 不会动。');