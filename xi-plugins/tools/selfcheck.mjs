/**
 * 自检：把「插件目录 / bundle 依赖 / bundle patch / preset 列表 / setup 清单 / 语法 / 硬编码路径」
 * 全部对一遍，找出不一致。
 *
 * 用法：node xi-plugins/tools/selfcheck.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const PLUGINS = path.join(REPO, 'xi-plugins');

let problems = 0;
const problem = (msg) => {
  problems += 1;
  console.log(`  ❌ ${msg}`);
};
const ok = (msg) => console.log(`  ✅ ${msg}`);

// ── 1. 插件目录完整性 ──
console.log('\n[1] 插件目录完整性');
/** 组合包：只有 package.json + cordis.patch.yml，没有 index.js（这是正常的） */
const BUNDLE_ONLY = new Set(['xi-bundle']);
/**
 * 已退役、只留代码做对照的插件（20261105 橘子定：xi-proactive 的空闲时间被 xi-own-time 替掉）。
 * 不注册、不跑，所以不要求它进配置面板分组；代码留着是因为 `lib/kick.js` 还被
 * `image-kick-test.mjs` 当回归样本用。
 */
const RETIRED = new Set(['xi-proactive']);
/** 纯 UI 插件：用 exports 而不是 main */
const EXPORTS_STYLE = new Set(['xi-config-ui']);
/**
 * 纯库，不是 Cordis 插件：没有 apply，也不该有 Config / 配置面板分组。
 * `xi-play-stop` 是三个游戏包共用的「喊停标记」读法（20261107 抽出来的）。
 */
const LIBRARY = new Set(['xi-play-stop', 'xi-shared']);

const dirs = fs
  .readdirSync(PLUGINS, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.startsWith('xi-'))
  .map((e) => e.name);

for (const name of dirs) {
  const dir = path.join(PLUGINS, name);
  const pkg = path.join(dir, 'package.json');
  const index = path.join(dir, 'index.js');
  if (!fs.existsSync(pkg)) {
    problem(`${name} 缺 package.json`);
    continue;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8'));
    if (parsed.name !== name) problem(`${name} 的 package.json name 是 ${parsed.name}（不一致）`);
    if (!parsed.description) problem(`${name} 缺 description`);

    if (BUNDLE_ONLY.has(name)) {
      // 组合包必须有 patch
      if (!parsed.dsh?.bundle?.patch) problem(`${name} 是组合包但缺 dsh.bundle.patch`);
    } else if (EXPORTS_STYLE.has(name)) {
      if (!parsed.exports?.['.']) problem(`${name} 既没 main 也没 exports['.']`);
    } else if (parsed.main !== 'index.js') {
      problem(`${name} 的 main 不是 index.js`);
    }

    if (!BUNDLE_ONLY.has(name) && !fs.existsSync(index)) problem(`${name} 缺 index.js`);
  } catch (error) {
    problem(`${name} 的 package.json 解析失败：${String(error)}`);
  }
}
if (!problems) ok(`${dirs.length} 个插件目录完整`);

// ── 2. 语法 ──
console.log('\n[2] 语法检查');
let syntaxBad = 0;
for (const name of dirs) {
  const index = path.join(PLUGINS, name, 'index.js');
  if (!fs.existsSync(index)) continue;
  const r = spawnSync(process.execPath, ['--check', index], { encoding: 'utf8' });
  if (r.status !== 0) {
    syntaxBad += 1;
    problem(`${name}/index.js 语法错误：${String(r.stderr).slice(0, 120)}`);
  }
  // lib 下的文件也查
  const lib = path.join(PLUGINS, name, 'lib');
  if (fs.existsSync(lib)) {
    for (const file of fs.readdirSync(lib).filter((f) => f.endsWith('.js'))) {
      const rr = spawnSync(process.execPath, ['--check', path.join(lib, file)], { encoding: 'utf8' });
      if (rr.status !== 0) {
        syntaxBad += 1;
        problem(`${name}/lib/${file} 语法错误：${String(rr.stderr).slice(0, 120)}`);
      }
    }
  }
}
if (!syntaxBad) ok('全部 index.js + lib/*.js 语法通过');

// ── 3. bundle 依赖 vs 实际目录 ──
console.log('\n[3] xi-bundle 依赖');
const bundlePkg = JSON.parse(fs.readFileSync(path.join(PLUGINS, 'xi-bundle', 'package.json'), 'utf8'));
const deps = Object.keys(bundlePkg.dependencies ?? {});
for (const dep of deps) {
  if (!dirs.includes(dep)) problem(`bundle 依赖了不存在的插件：${dep}`);
}
ok(`bundle 依赖 ${deps.length} 个，全部存在`);

// ── 4. bundle patch 的 insert vs 实际插件 ──
console.log('\n[4] bundle patch');
const patchText = fs.readFileSync(path.join(PLUGINS, 'xi-bundle', 'cordis.patch.yml'), 'utf8');
const insertIds = [...patchText.matchAll(/^\s{4}- id: ([\w-]+)$/gm)].map((m) => m[1]);
for (const id of insertIds) {
  if (!dirs.includes(id)) problem(`patch 里 insert 了不存在的插件：${id}`);
  if (!deps.includes(id)) problem(`patch 里 insert 了 ${id}，但 bundle 依赖里没有它`);
}
ok(`patch insert ${insertIds.length} 个：${insertIds.join(', ')}`);

// ── 5. preset 列表 vs 实际插件 ──
console.log('\n[5] xi-preset 的 plugins');
const presetSrc = fs.readFileSync(path.join(PLUGINS, 'xi-preset', 'index.js'), 'utf8');
const presetIds = [...presetSrc.matchAll(/id: '([\w-]+)'/g)].map((m) => m[1]).filter((id) => id.startsWith('xi-'));
for (const id of presetIds) {
  if (!dirs.includes(id)) problem(`preset 挂了不存在的插件：${id}`);
  if (!deps.includes(id)) problem(`preset 挂了 ${id}，但 bundle 依赖里没有它`);
}
ok(`preset 挂 ${presetIds.length} 个：${presetIds.join(', ')}`);

// ── 6. setup.mjs 清单 vs 实际目录 ──
console.log('\n[6] dsh/setup.mjs 清单');
const setupSrc = fs.readFileSync(path.join(REPO, 'dsh', 'setup.mjs'), 'utf8');
/** 取某个 `const XXX = [...]` 数组里的字符串 */
const readArray = (name) => {
  const start = setupSrc.indexOf(`const ${name}`);
  const end = setupSrc.indexOf('];', start);
  if (start < 0 || end <= start) return [];
  return [...setupSrc.slice(start, end).matchAll(/'([\w-]+)'/g)].map((m) => m[1]);
};
// 插件目录要么在 XI_PLUGINS（普通插件），要么在 XI_BUNDLES（组合包，如 xi-bundle / xi-config-ui）
const setupIds = [...new Set([...readArray('XI_PLUGINS'), ...readArray('XI_BUNDLES')])];
const missingInSetup = dirs.filter((d) => !setupIds.includes(d));
const extraInSetup = setupIds.filter((id) => !dirs.includes(id));
if (missingInSetup.length) problem(`setup 清单漏了：${missingInSetup.join(', ')}`);
if (extraInSetup.length) problem(`setup 清单多了不存在的：${extraInSetup.join(', ')}`);
if (!missingInSetup.length && !extraInSetup.length) ok(`setup 清单 ${setupIds.length} 个，与目录一致`);

// ── 7. 硬编码旧路径 ──
console.log('\n[7] 硬编码旧路径');
const OLD = 'A大肥鱼';
let oldHits = 0;
const walk = (dir, depth = 0) => {
  if (depth > 4) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'data') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, depth + 1);
    else if (/\.(js|mjs|json|yml)$/.test(entry.name)) {
      // 自己这个文件里有检测常量，跳过
      if (entry.name === 'selfcheck.mjs') continue;
      const text = fs.readFileSync(full, 'utf8');
      if (text.includes(OLD)) {
        oldHits += 1;
        problem(`${path.relative(REPO, full)} 含旧路径 ${OLD}`);
      }
    }
  }
};
walk(PLUGINS);
if (!oldHits) ok('无硬编码旧路径');

// ── 8. 单测文件在不在 ──
console.log('\n[8] 单测');
const tmpDir = path.join(REPO, 'data', 'tmp');
const tests = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter((f) => f.endsWith('-test.mjs')) : [];
ok(`找到 ${tests.length} 个单测文件`);

// ── 9. 类型检查标注（用户 20261102 定的规矩：以后每个插件都要加） ──
console.log('\n[9] // @ts-check');
{
  /** 组合包没有 index.js，跳过 */
  let missing = 0;
  for (const name of dirs) {
    if (BUNDLE_ONLY.has(name)) continue;
    const files = [path.join(PLUGINS, name, 'index.js')];
    const lib = path.join(PLUGINS, name, 'lib');
    if (fs.existsSync(lib)) {
      for (const f of fs.readdirSync(lib).filter((x) => x.endsWith('.js'))) files.push(path.join(lib, f));
    }
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (!text.trimStart().startsWith('// @ts-check')) {
        missing += 1;
        problem(`${path.relative(PLUGINS, file).replace(/\\/g, '/')} 缺 // @ts-check`);
      }
    }
  }
  if (!missing) ok('所有插件 .js 都有 // @ts-check');
  console.log('     类型检查：node node_modules/typescript/bin/tsc -p xi-plugins/jsconfig.json --noEmit');
}

// ── 11. 数据视图：DATA_KINDS 与 readData 的 switch 必须一致 ──
console.log('\n[11] 数据视图');
{
  const dataSrc = fs.readFileSync(path.join(PLUGINS, 'xi-config-ui', 'lib', 'data.js'), 'utf8');
  const kinds = [...dataSrc.matchAll(/\{ kind: '([\w-]+)'/g)].map((m) => m[1]);
  const switchSrc = dataSrc.slice(dataSrc.indexOf('export async function readData'));
  const cases = [...switchSrc.matchAll(/case '([\w-]+)':/g)].map((m) => m[1]);

  if (kinds.length === 0) {
    problem('没从 lib/data.js 抽出 DATA_KINDS（是不是改了写法？）');
  } else {
    const missingImpl = kinds.filter((k) => !cases.includes(k));
    const missingList = cases.filter((k) => !kinds.includes(k));
    if (missingImpl.length) problem(`DATA_KINDS 里这些没有实现：${missingImpl.join(', ')}`);
    if (missingList.length) problem(`readData 有 case 但没登记进 DATA_KINDS：${missingList.join(', ')}`);
    if (!missingImpl.length && !missingList.length) {
      ok(`${kinds.length} 个数据视图都实现且登记了`);
    }
  }
}

// ── 10. 每个插件都在配置面板的分组里（否则会落到「其他」组） ──
console.log('\n[10] 配置面板分组');
{
  const clientSrc = fs.readFileSync(path.join(PLUGINS, 'xi-config-ui', 'client.js'), 'utf8');
  // 只取 GROUPS 数组那一段，别把 TITLES 之类的字符串算进来
  const start = clientSrc.indexOf('const GROUPS = [');
  const end = clientSrc.indexOf('];', start);
  const region = start >= 0 && end > start ? clientSrc.slice(start, end) : '';
  const grouped = new Set([...region.matchAll(/'(xi-[\w-]+)'/g)].map((m) => m[1]));

  if (grouped.size === 0) {
    problem('没从 client.js 抽出 GROUPS（是不是改了写法？）');
  } else {
    const notGrouped = dirs.filter((d) => !BUNDLE_ONLY.has(d) && !RETIRED.has(d) && !LIBRARY.has(d) && !grouped.has(d));
    if (notGrouped.length) {
      problem(`这些插件没进配置面板分组（会落到「其他」）：${notGrouped.join(', ')}`);
    } else {
      ok(`${grouped.size} 个插件都分好组了`);
    }
    // 反过来：分组里写了不存在的插件名（typo）
    const ghosts = [...grouped].filter((id) => !dirs.includes(id));
    if (ghosts.length) problem(`分组里写了不存在的插件：${ghosts.join(', ')}`);
  }
}

// ── 12. 护栏：视频域 / 手机域不得有平台侧代发出口（待办 E7） ──
console.log('\n[12] 护栏：平台侧代发出口');
{
  const GUARD_DIRS = ['xi-video', 'xi-phone'];

  /** 递归读一个插件目录下的 js/mjs 源文本 */
  const readDirSources = (dir) => {
    /** @type {{file: string, text: string}[]} */
    const out = [];
    const go = (d, depth = 0) => {
      if (depth > 3) return;
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        if (entry.name === 'node_modules') continue;
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) go(full, depth + 1);
        else if (/\.(js|mjs)$/.test(entry.name)) {
          out.push({
            file: path.relative(PLUGINS, full).replace(/\\/g, '/'),
            text: fs.readFileSync(full, 'utf8'),
          });
        }
      }
    };
    go(dir);
    return out;
  };

  /** 工具名里出现这些词 = 平台代发（评论 / 回复 / @ / 私信） */
  const BAN_TOKENS = new Set(['comment', 'comments', 'reply', 'replies', 'at', 'dm', 'dms']);
  /** 源码直连平台的痕迹 */
  const BAN_SOURCES = [
    { re: /api\.bilibili\.com/i, why: 'b 站 API 域名' },
    { re: /passport\.bilibili/i, why: 'b 站登录接口' },
    { re: /\/x\/v2?\/reply|\/msg\/send|\/x\/relation\/modify/i, why: 'b 站回复 / 私信 / 关注接口路径' },
    { re: /SESSDATA/i, why: 'b 站 cookie（SESSDATA）' },
  ];

  /** @type {string[]} */
  const toolNames = [];
  let bad = 0;

  for (const name of GUARD_DIRS) {
    for (const { file, text } of readDirSources(path.join(PLUGINS, name))) {
      for (const m of text.matchAll(/name:\s*'([a-z][a-z0-9_]*)'/g)) {
        const tool = m[1];
        toolNames.push(tool);
        const hit = tool.split('_').filter((t) => BAN_TOKENS.has(t));
        if (hit.length) {
          bad += 1;
          problem(`${file} 注册了平台代发类工具 ${tool}（工具名命中 ${hit.join(' / ')}）`);
        }
      }
      for (const { re, why } of BAN_SOURCES) {
        if (re.test(text)) {
          bad += 1;
          problem(`${file} 含 ${why}：代码在直连平台`);
        }
      }
    }
  }

  // 占位符 `name: 'x'` 也会被上面的正则扫到，这里只保留真正注册过的工具名去重
  const uniqTools = [...new Set(toolNames)];
  if (!bad) ok(`视频域 / 手机域 ${uniqTools.length} 个工具：无 comment / @ / dm 出口，无平台 API 直连`);

  // 反向断言：**求助通道必须还在**（她卡住时只有这条路能喊人）
  const ASK_TOOLS = ['phone_ask', 'phone_show', 'phone_clip'];
  const lostAsk = ASK_TOOLS.filter((t) => !uniqTools.includes(t));
  if (lostAsk.length) problem(`求助通道丢了：${lostAsk.join(', ')}（她卡住 / 需要他决定时没人可问）`);

  const phoneSrc = readDirSources(path.join(PLUGINS, 'xi-phone'))
    .map((x) => x.text)
    .join('\n');
  if (!/sendPrivateMsg/.test(phoneSrc)) {
    problem('xi-phone 不再发 QQ 私聊（sendPrivateMsg 消失）——求助通道断链');
  } else if (!lostAsk.length) {
    ok(`求助通道在：${ASK_TOOLS.join(' / ')} → QQ 私聊（只发 ownerQq，群里拒绝）`);
  }
}

// ── 13. 注册工具的插件必须 inject `tools` ──
/*
 * 20261103 实测的坑：`ctx.tools.register` 要求本插件 inject 里声明 'tools'，
 * 否则 cordis 直接抛 `cannot get property "tools" without inject`，
 * 而插件外层 try/catch 只打一条 WARN 就过去了——工具静默消失，selfcheck 也照旧全绿。
 * 踩到的三个：xi-image（四个生图工具全没了）/ xi-stickers（翻库、存图）/ xi-play（play_history）。
 */
console.log('\n[13] 注册工具的插件要声明 tools 依赖');
{
  const broken = [];
  for (const name of fs.readdirSync(PLUGINS)) {
    const index = path.join(PLUGINS, name, 'index.js');
    if (!fs.existsSync(index)) continue;
    const text = fs.readFileSync(index, 'utf8');
    if (!text.includes('ctx.tools.')) continue;
    const inject = text.match(/export const inject = \[([^\]]*)\]/);
    if (!inject || !/['"]tools['"]/.test(inject[1])) broken.push(name);
  }
  if (broken.length) {
    problem(`用了 ctx.tools 却没 inject 'tools'：${broken.join('、')}（工具会静默注册失败）`);
  } else {
    ok('用了 ctx.tools 的插件都声明了 tools');
  }
}

// ── 14. 直接读宿主服务（ctx.xxx）就必须 inject，否则会抛 ──
/*
 * 20261103 实测的另一个坑：`ctx.webServer` 没 inject 时**直接抛**
 * `cannot get property "webServer" without inject`，外面套 try/catch 就变成「永远拿不到」——
 * xi-cost 的 /xi/budget 因此从来没注册过（预算页一直读默认值）。
 * 要点：可选服务用 `ctx.get('名字', false)`，不要用 `ctx.名字?.` 兜底。
 */
console.log('\n[14] 直接读宿主服务前要 inject');
{
  const HOST_SERVICES = [
    'tools',
    'webServer',
    'attachments',
    'llm',
    'agents',
    'agentPresets',
    'agentDefaultModel',
    'systemPrompt',
  ];
  const bad = [];
  /** 递归读一个插件目录里的 .js / .mjs（跳过 node_modules） */
  const readSources = (dir) => {
    /** @type {Array<{path:string,text:string}>} */
    const out = [];
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name === 'node_modules') continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(js|mjs)$/.test(entry.name)) out.push({ path: full, text: fs.readFileSync(full, 'utf8') });
      }
    };
    walk(dir);
    return out;
  };
  for (const name of fs.readdirSync(PLUGINS)) {
    const dir = path.join(PLUGINS, name);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    // 只查插件（有 package.json）；`tools/`、`types/` 不是插件
    if (!fs.existsSync(path.join(dir, 'package.json'))) continue;
    const inject = (() => {
      const index = path.join(dir, 'index.js');
      if (!fs.existsSync(index)) return '';
      const match = fs.readFileSync(index, 'utf8').match(/export const inject = \[([^\]]*)\]/);
      return match ? match[1] : '';
    })();
    const sources = readSources(dir);
    for (const service of HOST_SERVICES) {
      if (new RegExp(`['"]${service}['"]`).test(inject)) continue;
      // 只认 `ctx.服务名` / `ctx.服务名?.`，不认 `ctx.get('服务名')`
      const re = new RegExp(`ctx\\.${service}\\b`);
      // 先去掉注释：注释里写「别用 ctx.webServer」也是命中过（20261103 实测）
      const stripComments = (/** @type {string} */ text) =>
        text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\n)\s*\/\/[^\n]*/g, '$1');
      const hit = sources.find((file) => re.test(stripComments(file.text)));
      if (hit) bad.push(`${name}/${path.relative(dir, hit.path).replace(/\\/g, '/')} → ${service}`);
    }
  }
  if (bad.length) problem(`直接用了宿主服务却没 inject（会抛）：${bad.join('；')}`);
  else ok('没有「未 inject 就直读宿主服务」的写法');
}

// ── 汇总 ──
console.log(`\n${'='.repeat(50)}`);
if (problems === 0) console.log('✅ 全部检查通过');
else console.log(`❌ 发现 ${problems} 个问题`);
process.exit(problems ? 1 : 0);
