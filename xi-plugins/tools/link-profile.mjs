/**
 * 把 xi-bundle 的依赖全部接进 dsh 的 `xi` profile（写依赖声明 + 建 junction）。
 *
 * 为什么自己建 junction，而不是 `pnpm install`：
 *   - profile 在 C: 盘、仓库在 D: 盘，`link:` 只能写相对路径，跨盘写不出来；
 *   - pnpm 10.9.0 对 `link:D:/...` 会把盘符当相对路径，junction 被拼成
 *     `C:\...\.dsh\profiles\xi\D:\...\xi-plugins\xi-phone`（20261102 实测，22 个全坏）；
 *   - profile 对 `xi-bundle` 用 `link:` 时 pnpm 不递归装它的依赖，于是运行时
 *     `Cannot find package 'xi-phone'`（A6 实测：20 个插件全部 failed to import）。
 * mklink /J 能跨盘，且改仓库代码立刻生效（迁移期需要的正是这个）。
 *
 * **注意：不要在 profile 目录里跑 `pnpm install` / `dsh plugin ... install`**，
 * 那会把 junction 冲掉并重建成坏路径；冲掉了就重跑本脚本。
 *
 * 用法：
 *   node xi-plugins/tools/link-profile.mjs                     写依赖声明 + 修好所有 junction（默认 desktop）
 *   node xi-plugins/tools/link-profile.mjs --profile=xi         同上，但针对 `xi` 那份
 *   node xi-plugins/tools/link-profile.mjs --check              只看状态，不改任何东西
 *
 * **哪个 profile 才是真的**（20261117 查实）：桌面版跑的是 `desktop`
 * （宿主启动参数里就是 `…\.dsh\profiles\desktop`，日志里 xi-core 的 cwd 也是它）；
 * `xi` 是早期 `dsh --profile xi` 那套，留着一起维护。以前这里写死 `xi`，
 * 结果「`xi` 修好了 43/43、`desktop` 里 still missing」——xi-files 就是这么漏掉的。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const PLUGINS = path.join(REPO, 'xi-plugins');
const profileName = (process.argv.find((arg) => arg.startsWith('--profile=')) ?? '--profile=desktop').split('=')[1];
const PROFILE = path.join(os.homedir(), '.dsh', 'profiles', profileName);
const MODULES = path.join(PROFILE, 'node_modules');
const checkOnly = process.argv.includes('--check');

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const norm = (p) => path.resolve(p).toLowerCase();

const bundle = readJson(path.join(PLUGINS, 'xi-bundle', 'package.json'));
const names = Object.keys(bundle.dependencies ?? {});
if (names.length === 0) {
  console.error('xi-bundle/package.json 里没有 dependencies，先检查组合包');
  process.exit(1);
}

const missingOnDisk = names.filter((name) => !fs.existsSync(path.join(PLUGINS, name)));
if (missingOnDisk.length > 0) {
  console.error(`xi-bundle 里写了但仓库里没有：${missingOnDisk.join('、')}`);
  process.exit(1);
}

/** windows junction 的目标对不对 */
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
  return norm(real) === norm(target) ? 'ok' : 'wrong-target';
}

/** 只删 junction 本身（cmd rmdir 不带 /S，真实目录会失败 → 天然保护） */
function removeLink(linkPath) {
  execSync(`cmd /c rmdir "${linkPath}"`, { stdio: 'ignore' });
}

/**
 * `pnpm install` 有时不建 junction、而是把 `file:` 依赖**拷一份**进来。
 * 拷进来的真目录要整个删掉才能改回 junction——只删和仓库同名的 xi-* 包，
 * 且必须确认它自己的 package.json.name 对得上（官方的 dsh 包一个都别碰）。
 */
function removeCopiedDir(linkPath, name) {
  const pkgFile = path.join(linkPath, 'package.json');
  if (!fs.existsSync(pkgFile)) throw new Error(`${linkPath} 没有 package.json，不敢删`);
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  if (pkg.name !== name) {
    throw new Error(`${linkPath} 的 package.json 写的是 ${pkg.name}，和 ${name} 对不上，不敢删`);
  }
  fs.rmSync(linkPath, { recursive: true, force: true });
}

function makeLink(linkPath, target) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  execSync(`cmd /c mklink /J "${linkPath}" "${target}"`, { stdio: 'ignore' });
}

/** 目标：bundle 自己 + 它的每个依赖，全部 junction 到仓库 */
const wanted = [
  ['xi-bundle', path.join(PLUGINS, 'xi-bundle')],
  ...names.map((name) => [name, path.join(PLUGINS, name)]),
];

const fixed = [];
const broken = [];
const ok = [];

for (const [name, target] of wanted) {
  const linkPath = path.join(MODULES, name);
  const state = linkState(linkPath, target);
  if (state === 'ok') {
    ok.push(name);
    continue;
  }
  if (checkOnly) {
    broken.push(`${name}（${state}）`);
    continue;
  }
  if (state === 'not-a-link') removeCopiedDir(linkPath, name);
  else if (state !== 'missing') removeLink(linkPath);
  makeLink(linkPath, target);
  fixed.push(`${name}（原状态 ${state}）`);
}

// 依赖声明：只写进 package.json 让 dsh 知道 profile 里该有哪些包；
// 真正的解析靠上面的 junction，所以这里不写 `link:`（那串路径 pnpm 会解析错）。
const pkgPath = path.join(PROFILE, 'package.json');
if (!checkOnly) {
  const current = fs.existsSync(pkgPath) ? readJson(pkgPath) : {};
  const xiNames = new Set(wanted.map(([name]) => name));

  /*
   * 第三方依赖必须原样保留。
   * 之前这里只写 xi-*，结果 `pnpm add dsh-video-storyboard` 装进来的包
   * 一跑本脚本就被从 dependencies 里抹掉——装了却永远不加载（20261102 踩到）。
   */
  const external = Object.fromEntries(
    Object.entries(current.dependencies ?? {}).filter(([name]) => !xiNames.has(name)),
  );

  /*
   * 第三方 bundle 要挂进 dsh.profile.bundles，否则 dsh 只加载列出来的那些。
   * 判据：它的根目录有 cordis.patch.yml（dsh 的 bundle 约定），且不是 xi-* 插件。
   */
  const bundles = [...(current.dsh?.profile?.bundles ?? ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])];
  for (const name of Object.keys(external)) {
    if (bundles.includes(name)) continue;
    if (fs.existsSync(path.join(MODULES, name, 'cordis.patch.yml'))) bundles.push(name);
  }
  if (!bundles.includes('xi-bundle')) bundles.push('xi-bundle');

  const next = {
    name: current.name ?? 'dsh-profile-xi',
    private: true,
    dependencies: {
      ...external,
      ...Object.fromEntries(wanted.map(([name, target]) => [name, `file:${target.replace(/\\/g, '/')}`])),
    },
    dsh: {
      ...(current.dsh ?? {}),
      profile: {
        ...(current.dsh?.profile ?? {}),
        bundles,
      },
    },
  };
  if (JSON.stringify(current) !== JSON.stringify(next)) {
    if (fs.existsSync(pkgPath)) {
      const bak = `${pkgPath}.bak-${Date.now()}`;
      fs.copyFileSync(pkgPath, bak);
      console.log(`已备份原文件：${path.basename(bak)}`);
    }
    fs.writeFileSync(pkgPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    console.log(`已写 ${pkgPath}（${wanted.length} 个依赖声明）`);
  }
}

console.log(`\nprofile：${PROFILE}`);
console.log(`  本来就对：${ok.length} 个`);
if (fixed.length > 0) console.log(`  已修好：${fixed.length} 个\n    ${fixed.join('\n    ')}`);
if (broken.length > 0) console.log(`  坏的：${broken.length} 个\n    ${broken.join('\n    ')}`);
if (checkOnly) {
  console.log(broken.length === 0 ? '\n✅ 全部就位' : '\n❌ 有坏的，去掉 --check 重跑修一遍');
  process.exit(broken.length === 0 ? 0 : 1);
}
console.log('\n别在 profile 里跑 pnpm install（会冲掉 junction，重跑本脚本修复）');
console.log('验一遍：node data/tmp/run-xi.mjs 30');