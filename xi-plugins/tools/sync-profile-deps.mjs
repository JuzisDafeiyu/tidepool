// @ts-check
/**
 * 把 `xi-bundle` 的依赖（xi-* 插件）同步进 xi 档 profile 的 `package.json`。
 *
 * 为什么需要：`~/.dsh/profiles/xi/package.json` 是平铺列依赖的，仓库新加了插件
 * （20261104 拉下来的 xi-mc / xi-spire / xi-stardew / xi-handoff / xi-pc）后，
 * 光有 `xi-bundle` 里的声明不够 —— 宿主 import 不到，注册日志里就没它们。
 *
 * 用法：node xi-plugins/tools/sync-profile-deps.mjs
 *       然后到 profile 目录跑一次 pnpm install（见输出里的下一步）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '../..');
const bundleFile = path.join(repo, 'xi-plugins', 'xi-bundle', 'package.json');
const pfile = path.join(os.homedir(), '.dsh', 'profiles', 'xi', 'package.json');

const bundle = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
const pkg = JSON.parse(fs.readFileSync(pfile, 'utf8'));
pkg.dependencies ??= {};

const added = [];
for (const name of Object.keys(bundle.dependencies ?? {})) {
  if (pkg.dependencies[name]) continue;
  pkg.dependencies[name] = `file:${path.join(repo, 'xi-plugins', name).replace(/\\/g, '/')}`;
  added.push(name);
}
fs.writeFileSync(pfile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

console.log(`同步 ${added.length} 个新依赖：${added.join(', ') || '(无)'}`);
console.log('下一步：cd 到 profile 目录，用 dsh 自带的 node + pnpm 跑');
console.log('  install --no-strict-peer-dependencies --no-frozen-lockfile --config.confirmModulesPurge=false');