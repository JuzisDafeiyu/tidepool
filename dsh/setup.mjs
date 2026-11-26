/**
 * 一条命令还原本机的 dsh profile（跨机器同步用）。
 *
 * 用法：node dsh/setup.mjs
 *
 * 做四件事：
 *   1. 找到 dsh 安装目录（用它的 node / pnpm，避免本机 Node 版本太老）；
 *   2. 生成 ~/.dsh/profiles/desktop/package.json（依赖路径按当前仓库算）；
 *   3. 把 dsh/cordis.patch.yml 复制过去（旧文件自动备份）；
 *   4. pnpm install 还原 node_modules + 重建 xi-* 的 junction。
 *
 * 以后换了电脑 / 换了克隆路径，只要 git pull + node dsh/setup.mjs 就能对齐。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
/** pnpm 的 link: 对分隔符敏感，统一成正斜杠 */
const REPO_POSIX = REPO.replace(/\\/g, '/');
const PROFILE = path.join(os.homedir(), '.dsh', 'profiles', 'desktop');
const NM = path.join(PROFILE, 'node_modules');

/** xi-* 插件清单（bundle 内部挂的 9 个 + 2 个 bundle 本身） */
const XI_PLUGINS = [
  'xi-core',
  'xi-soul',
  'xi-onebot',
  'xi-persona-prompt',
  'xi-preset',
  'xi-memory',
  'xi-context',
  'xi-tools-memory',
  'xi-persona',
  'xi-dialog',
  'xi-handoff',
  'xi-own-time',
  'xi-proactive',
  'xi-journal',
  'xi-knowledge',
  'xi-presence',
  'xi-todo',
  'xi-money',
  'xi-observe',
  'xi-preferences',
  'xi-capabilities',
  'xi-backup',
  'xi-cost',
  'xi-phone',
  'xi-pc',
  'xi-spire',
  'xi-stardew',
  'xi-mc',
  'xi-video',
  'xi-steam',
  'xi-websearch',
  'xi-doc',
  'xi-music',
  'xi-skills',
  'xi-insight',
  'xi-play',
  'xi-stickers',
  'xi-image',
  'xi-live2d',
  'xi-voice',
  'xi-play-loop',
  'xi-play-stop',
  'xi-bridge',
  'xi-files',
  'xi-numen',
  'xi-shared',
];
const XI_BUNDLES = ['xi-bundle', 'xi-config-ui'];

/** 在常见安装位置里找 dsh（认 resources/runtime/.../node 这个标志） */
function findDshHome() {
  const candidates = [
    // 显式指定优先（安装目录自选时用，报错提示也会指向它）
    process.env.DSH_HOME,
    'D:/deepseek',
    'C:/deepseek',
    'C:/Program Files/DeepSeek Harness',
    'C:/Program Files/deepseek-harness',
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'DeepSeek Harness'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'deepseek-harness'),
  ];
  for (const base of candidates.filter(Boolean)) {
    const node = path.join(base, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
    if (fs.existsSync(node)) return base;
  }
  return null;
}

const dshHome = findDshHome();
if (!dshHome) {
  console.error('找不到 dsh 安装目录（试过 D:/deepseek、Program Files 等）。');
  console.error('请手动把 DSH_HOME 环境变量指向 dsh 安装目录后重试。');
  process.exit(1);
}

const DSH_NODE = path.join(dshHome, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
const DSH_PNPM = path.join(dshHome, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs');

console.log('dsh 安装目录:', dshHome);
console.log('仓库目录:    ', REPO);
console.log('profile 目录:', PROFILE);

// ── 1. 生成 package.json ──
const pkg = {
  name: 'dsh-profile-desktop',
  private: true,
  dependencies: {
    'xi-bundle': `link:${REPO_POSIX}/xi-plugins/xi-bundle`,
    'xi-config-ui': `link:${REPO_POSIX}/xi-plugins/xi-config-ui`,
  },
  dsh: {
    profile: {
      // dsh-better-sidebar 20261102 卸载：右侧工作台整套不要了，「汐设置」走 dsh 自带的
      // sidebar.panellist + main（见 dsh/README.md「当前环境声明」）
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', ...XI_BUNDLES],
    },
  },
};

fs.mkdirSync(PROFILE, { recursive: true });
const pkgFile = path.join(PROFILE, 'package.json');
if (fs.existsSync(pkgFile)) {
  fs.copyFileSync(pkgFile, `${pkgFile}.bak-setup`);
}
fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
console.log('\n[1/4] package.json 已生成');

// ── 2. 复制 patch ──
const patchSrc = path.join(HERE, 'cordis.patch.yml');
const patchDst = path.join(PROFILE, 'cordis.patch.yml');
if (fs.existsSync(patchDst)) {
  fs.copyFileSync(patchDst, `${patchDst}.bak-setup`);
}
fs.copyFileSync(patchSrc, patchDst);
console.log('[2/4] cordis.patch.yml 已复制（旧文件备份为 .bak-setup）');

// ── 2b. xi 档（她的宿主）patch：仓库里有一份，setup 一并部署 ──
// 20261103 补：原来只拷 desktop 档，`~/.dsh` 若被重建，她的模型路由 / 各域开关就全丢了。
const xiPatchSrc = path.join(REPO, 'xi-plugins', 'xi-bundle', 'profiles', 'xi.cordis.patch.yml');
const XI_PROFILE = path.join(os.homedir(), '.dsh', 'profiles', 'xi');
const xiPatchDst = path.join(XI_PROFILE, 'cordis.patch.yml');
if (fs.existsSync(xiPatchSrc)) {
  fs.mkdirSync(XI_PROFILE, { recursive: true });
  if (fs.existsSync(xiPatchDst)) {
    fs.copyFileSync(xiPatchDst, `${xiPatchDst}.bak-setup`);
  }
  fs.copyFileSync(xiPatchSrc, xiPatchDst);
  console.log('[2b/4] xi 档 cordis.patch.yml 已部署（旧文件备份为 .bak-setup）');
} else {
  console.log('[2b/4] 跳过：仓库里没有 xi.cordis.patch.yml（先跑 node xi-plugins/tools/profile-from-env.mjs --write）');
}

// ── 3. pnpm install（装 npm 依赖，还原 node_modules）──
console.log('[3/4] pnpm install 中（首次会下载，可能 1~3 分钟）…');
const install = spawnSync(DSH_NODE, [DSH_PNPM, 'install', '--no-strict-peer-dependencies'], {
  cwd: PROFILE,
  env: { ...process.env, NODE_OPTIONS: '' },
  encoding: 'utf8',
  timeout: 10 * 60_000,
});
const tail = (text) => String(text ?? '').trim().split('\n').slice(-6).join('\n');
if (install.stdout) console.log(tail(install.stdout));
if (install.stderr) console.log(tail(install.stderr));
if (install.status !== 0) {
  console.warn('⚠ pnpm install 返回非 0（常见原因：跨盘 link: 路径 bug），继续用 junction 兜底。');
}

// ── 4. 重建 junction（覆盖 pnpm 可能建错/漏建的）──
fs.mkdirSync(NM, { recursive: true });
const links = [
  ...XI_BUNDLES.map((name) => [name, path.join(REPO, 'xi-plugins', name)]),
  ...XI_PLUGINS.map((name) => [name, path.join(REPO, 'xi-plugins', name)]),
];
let ok = 0;
for (const [name, target] of links) {
  const linkPath = path.join(NM, name);
  try {
    fs.rmSync(linkPath, { recursive: true, force: true });
  } catch {}
  try {
    fs.symlinkSync(target, linkPath, 'junction');
    if (fs.existsSync(path.join(linkPath, 'package.json'))) ok += 1;
    else console.warn('⚠ junction 建了但读不到 package.json:', name);
  } catch (error) {
    console.warn('⚠ junction 失败:', name, String(error?.message ?? error));
  }
}
console.log(`[4/4] junction 重建：${ok}/${links.length}`);

// ── 验证 + vendored 兜底 ──
const SCHEMASTER_DEST = path.join(REPO, 'xi-plugins', 'node_modules', '@deepseek-ai', 'schemastery', 'package.json');

/** 从 dsh 的 app.asar 里提取单个文件（asar 头是 {"files"...} + 4 字节对齐数据区） */
function extractFromAsar(asarPath, innerPath, destPath) {
  const fd = fs.openSync(asarPath, 'r');
  const head = Buffer.alloc(1 << 26);
  const read = fs.readSync(fd, head, 0, head.length, 0);
  const start = head.indexOf('{"files"');
  if (start < 0) throw new Error('asar 头未找到（前 ' + read + ' 字节）');

  const text = head.subarray(start).toString('utf8');
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  const header = JSON.parse(text.slice(0, end));
  const base = Math.ceil((start + end) / 4) * 4;

  let node = header;
  for (const part of innerPath.split('/').filter(Boolean)) {
    node = node.files ? node.files[part] : undefined;
    if (!node) throw new Error('asar 内不存在：' + innerPath);
  }
  const size = node.size || 0;
  const offset = base + Number(node.offset || 0);
  const buf = Buffer.alloc(size);
  fs.readSync(fd, buf, 0, size, offset);
  fs.closeSync(fd);

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
}

/** 把 cosmokit + schemastery 从 dsh 的 asar 提取到 xi-plugins/node_modules（UI 配置表单的地基） */
function vendorSchemastery() {
  const asar = path.join(dshHome, 'resources', 'app.asar');
  if (!fs.existsSync(asar)) throw new Error('找不到 app.asar：' + asar);
  const dest = path.join(REPO, 'xi-plugins', 'node_modules', '@deepseek-ai');
  const files = [
    ['cosmokit', 'lib/index.js'],
    ['cosmokit', 'package.json'],
    ['schemastery', 'lib/index.mjs'],
    ['schemastery', 'lib/index.cjs'],
    ['schemastery', 'package.json'],
  ];
  for (const [pkg, inner] of files) {
    extractFromAsar(asar, `dsh/node_modules/@deepseek-ai/${pkg}/${inner}`, path.join(dest, pkg, inner));
  }
}

if (!fs.existsSync(SCHEMASTER_DEST)) {
  console.log('  · schemastery 缺失，从 dsh 的 asar 重新提取…');
  try {
    vendorSchemastery();
    console.log('  · schemastery 已提取');
  } catch (error) {
    console.warn('  ⚠ 提取失败：' + String(error?.message ?? error));
  }
}

const checks = [
  ['xi-bundle', path.join(NM, 'xi-bundle', 'package.json')],
  ['xi-config-ui', path.join(NM, 'xi-config-ui', 'package.json')],
  ['schemastery', SCHEMASTER_DEST],
];
let bad = 0;
for (const [label, file] of checks) {
  if (fs.existsSync(file)) console.log(`  ✅ ${label}`);
  else {
    console.log(`  ❌ ${label} 缺失`);
    bad += 1;
  }
}

if (bad > 0) {
  console.log('\n有缺失项。常见修法：');
  console.log('  - schemastery 缺失：确认 dsh 安装目录里有 resources/app.asar');
}

console.log('\n完成。重启 DeepSeek Harness 生效。');
