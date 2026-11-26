/**
 * 把「仓库里互相 import 的 xi 包」链进**仓库根**的 `node_modules`。
 *
 * 为什么需要：
 *   - 单测和 `tsc` 都是从仓库根跑的，`import ... from 'xi-play-stop'` 要在
 *     `<repo>/node_modules/xi-play-stop` 找得到；只有 profile 里的 junction 不够。
 *   - 20261109 换公司机实测：11-07 抽出 `xi-play-stop` 之后没链这一步，
 *     tsc 报 3 个 `Cannot find module 'xi-play-stop'`，19 个单测整片红，
 *     而「功能其实没坏」——只有开发环境少了一条链接。
 *
 * 干什么：
 *   扫 xi-plugins 下所有插件里的 `from 'xi-xxx'` / `import('xi-xxx')`，
 *   对每个确实存在于 `xi-plugins/<name>` 的包，在 `<repo>/node_modules/<name>` 建 junction。
 *   幂等：已存在且指向对的不动；指向不对的修掉。
 *
 * 用法：
 *   node xi-plugins/tools/link-repo-deps.mjs          建 / 修
 *   node xi-plugins/tools/link-repo-deps.mjs --check  只看状态
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const PLUGINS = path.join(REPO, 'xi-plugins');
const MODULES = path.join(REPO, 'node_modules');
const checkOnly = process.argv.includes('--check');

const IMPORT_RE = /(?:from\s+|import\s*\(\s*)['"](xi-[a-z0-9-]+)['"]/g;

/** 递归收集一个目录下的 js/mjs（跳过 node_modules） */
function collect(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === PLUGINS && !entry.name.startsWith('xi-')) continue;
      collect(full, out);
    } else if (/\.(js|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const wanted = new Set();
for (const file of collect(PLUGINS)) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(IMPORT_RE)) wanted.add(m[1]);
}

const local = [...wanted].filter((name) => fs.existsSync(path.join(PLUGINS, name, 'index.js')));
const skipped = [...wanted].filter((name) => !local.includes(name));

if (!fs.existsSync(MODULES)) {
  if (checkOnly) {
    console.log('❌ 仓库根没有 node_modules，先装依赖');
    process.exit(1);
  }
  fs.mkdirSync(MODULES, { recursive: true });
}

/** junction 指向对不对 */
function linkState(linkPath, target) {
  let st;
  try {
    st = fs.lstatSync(linkPath);
  } catch {
    return 'missing';
  }
  if (!st.isSymbolicLink()) return 'not-a-link';
  let real;
  try {
    real = fs.readlinkSync(linkPath);
  } catch {
    return 'unreadable';
  }
  const resolved = path.resolve(path.dirname(linkPath), real);
  return path.resolve(resolved).toLowerCase() === path.resolve(target).toLowerCase() ? 'ok' : 'wrong';
}

function makeLink(linkPath, target) {
  try {
    fs.rmSync(linkPath, { recursive: true, force: true });
  } catch {
    /* 删不掉就交给下面报错 */
  }
  if (process.platform === 'win32') {
    execSync(`cmd /c mklink /J "${linkPath}" "${target}"`, { stdio: 'pipe' });
  } else {
    fs.symlinkSync(target, linkPath, 'dir');
  }
}

let broken = 0;
const fixed = [];

for (const name of local) {
  const link = path.join(MODULES, name);
  const target = path.join(PLUGINS, name);
  const state = linkState(link, target);
  if (state === 'ok') continue;

  if (checkOnly) {
    broken += 1;
    console.log(`❌ ${name} → ${state}`);
    continue;
  }
  makeLink(link, target);
  fixed.push(name);
  console.log(`✅ ${name}（${state} → 链好）`);
}

if (skipped.length > 0) {
  console.log(`（跳过不在仓库里的：${skipped.join('、')}）`);
}

if (checkOnly) {
  if (broken === 0) console.log(`✅ ${local.length} 个仓库内互相 import 的 xi 包都链好了`);
  else process.exit(1);
} else if (fixed.length === 0) {
  console.log(`✅ ${local.length} 个都在，不用动`);
} else {
  console.log(`修了 ${fixed.length} 个；共 ${local.length} 个`);
}
