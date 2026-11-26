/**
 * 桌宠启动器：找一个能用的 Electron 运行时，再跑 `electron-live2d/main.js`。
 *
 * 为什么不用 `npm run pet:start`：
 * 那条脚本调的是 `node_modules/.bin/electron`，而本机从未把 electron 装进依赖
 * （只用 `%LOCALAPPDATA%\electron\Cache` 里已有的压缩包解压了一份），
 * `npm run pet:start` 会直接报「electron 不是内部或外部命令」。
 *
 * 查找顺序：
 *   1. 项目 node_modules 里的 electron（标准安装）
 *   2. `%LOCALAPPDATA%\electron-runtime-<版本>`（本机解压出来的运行时）
 *   3. 都找不到 → 打印怎么装，然后退出码 1（不静默失败）
 *
 *   node electron-live2d/start.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

/** 一个 Electron 运行时的可执行文件路径（按平台拼） */
function exeIn(dir) {
  if (isWin) return path.join(dir, 'electron.exe');
  if (isMac) return path.join(dir, 'Electron.app', 'Contents', 'MacOS', 'Electron');
  return path.join(dir, 'electron');
}

function findElectron() {
  const candidates = [path.join(ROOT, 'node_modules', 'electron', 'dist')];

  // 本机解压出来的运行时：electron-runtime-43 / electron-runtime-45 ...
  const localAppData = process.env.LOCALAPPDATA || '';
  if (localAppData && existsSync(localAppData)) {
    for (const name of readdirSync(localAppData)) {
      if (name.startsWith('electron-runtime-')) candidates.push(path.join(localAppData, name));
    }
  }

  for (const dir of candidates) {
    const exe = exeIn(dir);
    if (existsSync(exe)) return exe;
  }
  return null;
}

const electron = findElectron();
if (!electron) {
  console.error('[pet] 找不到 Electron 运行时。二选一：');
  console.error('  ① npm i -D electron（会下载约 150 MB）');
  console.error('  ② 若 %LOCALAPPDATA%\\electron\\Cache 里已有 electron-v*.zip，解压到');
  console.error('     %LOCALAPPDATA%\\electron-runtime-43\\ 再运行本脚本');
  process.exit(1);
}

console.log(`[pet] 用 ${electron} 启动桌宠`);

/**
 * 关键：**必须去掉继承来的 `ELECTRON_RUN_AS_NODE`**（20261105 实机踩到）。
 *
 * 从 dsh 桌面宿主里起来时，环境里带着 `ELECTRON_RUN_AS_NODE=1`。那时 electron.exe
 * 不会自己当 Chromium 跑，而是「变成一个普通 node」：`--version` 打 node 的版本（v24.18.1），
 * main 里的 `require('electron')` 也拿不到内置模块，反而解析到 `node_modules/electron`
 * 那个 npm 包装器上——它发现 `dist/` 里没有 exe，就打印「Downloading Electron binary...」
 * 去联网下载，于是自检永远停在那一行。
 *
 * 只清这一个变量，别的环境照旧传下去。
 */
const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, [path.join(HERE, 'main.cjs'), ...process.argv.slice(2)], {
  cwd: ROOT,
  stdio: 'inherit',
  env: childEnv,
});

child.on('exit', (code) => process.exit(code ?? 0));
child.on('error', (error) => {
  console.error(`[pet] 启动失败：${error.message}`);
  process.exit(1);
});
