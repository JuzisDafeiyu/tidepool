/**
 * 生成杀戮尖塔本地知识库（`npm run kb:spire`）
 *
 * 为什么从游戏本体提取，而不是抓 wiki：游戏 `desktop-1.0.jar` 里自带官方
 * 简体中文本地化（`localization/zhs/*.json`），零反爬、离线、就是游戏里那套
 * 官方文本；灰机 wiki（sts.huijiwiki.com）实测被 Cloudflare 人机校验挡住（403）。
 *
 * 转出来的 markdown 放 `data/knowledge/spire/`，由 `src/knowledge/store.ts`
 * 切块、`kb_search` 离线可查——她玩的时候卡在「这牌什么效果 / 这遗物干嘛 /
 * 易伤是什么意思」时先翻这里，不用上网。
 *
 * 不引新依赖：读 jar 用系统 PowerShell（Windows 上游戏也是这么装的），
 * JSON 转 markdown 用 Node 内置。
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 默认游戏 jar（Steam 默认库；可用 --jar 或环境变量 STS_GAME_PATH 覆盖） */
const DEFAULT_JAR =
  process.env.STS_GAME_PATH
    ? join(process.env.STS_GAME_PATH, 'desktop-1.0.jar')
    : 'E:\\steam\\steamapps\\common\\SlayTheSpire\\desktop-1.0.jar';
const DEFAULT_OUT = 'data/knowledge/spire';

/** jar 里的本地化文件名 → 转出的 markdown 文件名 */
const CATEGORIES = [
  { json: 'cards', md: '卡牌.md', kind: 'cards' },
  { json: 'relics', md: '遗物.md', kind: 'relics' },
  { json: 'potions', md: '药水.md', kind: 'potions' },
  { json: 'monsters', md: '怪物.md', kind: 'monsters' },
  { json: 'events', md: '事件.md', kind: 'events' },
  { json: 'keywords', md: '关键词.md', kind: 'keywords' },
  { json: 'powers', md: '能力.md', kind: 'powers' },
  { json: 'characters', md: '角色.md', kind: 'characters' },
  { json: 'orbs', md: '充能球.md', kind: 'orbs' },
  { json: 'stances', md: '姿态.md', kind: 'stances' },
  { json: 'blights', md: '灾厄.md', kind: 'blights' },
] as const;

interface Options {
  jar: string;
  out: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { jar: DEFAULT_JAR, out: DEFAULT_OUT };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--jar' && argv[index + 1]) {
      options.jar = argv[index + 1];
      index += 1;
    } else if (arg === '--out' && argv[index + 1]) {
      options.out = argv[index + 1];
      index += 1;
    }
  }
  return options;
}

/** 从 jar 里把 localization/zhs/*.json 抽到临时目录（交给 PowerShell，Node 无内置 zip） */
async function extractJson(jar: string, outDir: string): Promise<void> {
  const names = CATEGORIES.map((item) => `'${item.json}'`).join(',');
  const script = [
    'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
    `\$z = [System.IO.Compression.ZipFile]::OpenRead('${jar}');`,
    `[System.IO.Directory]::CreateDirectory('${outDir}') | Out-Null;`,
    `foreach (\$n in @(${names})) {`,
    `  \$e = \$z.Entries | Where-Object { \$_.FullName -eq ('localization/zhs/' + \$n + '.json') };`,
    `  if (\$e) {`,
    `    \$s = \$e.Open();`,
    `    \$fs = [System.IO.File]::Create((Join-Path '${outDir}' (\$n + '.json')));`,
    `    \$s.CopyTo(\$fs); \$fs.Close(); \$s.Close();`,
    `  }`,
    `}`,
    `\$z.Dispose();`,
  ].join(' ');
  await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]);
}

/**
 * 清洗游戏富文本标记 → 可读中文
 *
 * - `!D!` `!M!` `!B!` 等是数值占位符（伤害 / 通用 / 格挡），转成「X」；
 * - `[G]` `[R]` `[B]` `[W]` `[E]` 是能量图标，转成「能量」；
 * - `#b` `#y` `#r` `#g` `#p` 是颜色标记（数字 / 关键词 / 负面 / 正面 / 能量），删掉；
 * - `NL` 换行、`~` 颤抖、`@` 图标。
 */
function cleanText(text: string): string {
  return text
    .replace(/![A-Za-z]+!/g, 'X')
    .replace(/\[[GRBWE]\]/g, '能量')
    .replace(/#[byrgp]/gi, '')
    .replace(/\s*NL\s*/gi, '\n')
    .replace(/[~@]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 把可能被数值插值拆开的字符串数组拼成一段，再清洗 */
function joinAndClean(parts: unknown): string {
  if (Array.isArray(parts)) {
    return cleanText(parts.map((item) => (typeof item === 'string' ? item : '')).join(''));
  }
  return cleanText(typeof parts === 'string' ? parts : '');
}

type JsonObject = Record<string, unknown>;

/** 取字符串字段，空 / 缺失时回退 */
function strOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 卡牌：NAME + DESCRIPTION + 可选 UPGRADE_DESCRIPTION */
function buildCards(data: JsonObject): string {
  const lines: string[] = ['# 卡牌', ''];
  for (const [, value] of Object.entries(data)) {
    const entry = value as JsonObject;
    const name = strOf(entry.NAME);
    if (!name) continue;
    const base = joinAndClean(entry.DESCRIPTION);
    const upgraded = joinAndClean(entry.UPGRADE_DESCRIPTION);
    lines.push(`## ${name}`);
    lines.push(base);
    if (upgraded && upgraded !== base) lines.push(`升级后：${upgraded}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** 遗物：NAME + DESCRIPTIONS + 可选 FLAVOR */
function buildRelics(data: JsonObject): string {
  const lines: string[] = ['# 遗物', ''];
  for (const [, value] of Object.entries(data)) {
    const entry = value as JsonObject;
    const name = strOf(entry.NAME);
    if (!name) continue;
    const desc = joinAndClean(entry.DESCRIPTIONS);
    lines.push(`## ${name}`);
    if (desc) lines.push(desc);
    lines.push('');
  }
  return lines.join('\n');
}

/** 药水 / 能力 / 充能球 / 姿态 / 灾厄：NAME + DESCRIPTIONS（结构同） */
function buildSimple(data: JsonObject, title: string): string {
  const lines: string[] = [`# ${title}`, ''];
  for (const [, value] of Object.entries(data)) {
    const entry = value as JsonObject;
    const name = strOf(entry.NAME);
    if (!name) continue;
    const desc = joinAndClean(entry.DESCRIPTIONS ?? entry.DESCRIPTION);
    lines.push(`## ${name}`);
    if (desc) lines.push(desc);
    lines.push('');
  }
  return lines.join('\n');
}

/** 怪物：NAME + MOVES（招式名列表） */
function buildMonsters(data: JsonObject): string {
  const lines: string[] = ['# 怪物', ''];
  for (const [, value] of Object.entries(data)) {
    const entry = value as JsonObject;
    const name = strOf(entry.NAME);
    if (!name) continue;
    const moves = Array.isArray(entry.MOVES)
      ? entry.MOVES.map((item) => strOf(item)).filter(Boolean)
      : [];
    lines.push(`## ${name}`);
    if (moves.length > 0) lines.push(`招式：${moves.join('、')}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** 事件：NAME + DESCRIPTIONS（分段剧情）+ OPTIONS（选项） */
function buildEvents(data: JsonObject): string {
  const lines: string[] = ['# 事件', ''];
  for (const [, value] of Object.entries(data)) {
    const entry = value as JsonObject;
    const name = strOf(entry.NAME);
    if (!name) continue;
    const descParts = Array.isArray(entry.DESCRIPTIONS)
      ? entry.DESCRIPTIONS.map((item) => joinAndClean(item)).filter((s) => s.length > 0)
      : [];
    const optionParts = Array.isArray(entry.OPTIONS)
      ? entry.OPTIONS.map((item) => joinAndClean(item)).filter((s) => s.length > 0 && s !== '离开')
      : [];
    lines.push(`## ${name}`);
    if (descParts.length > 0) lines.push(descParts.join('\n\n'));
    if (optionParts.length > 0) lines.push(`选项：${optionParts.join(' / ')}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** 关键词：`Game Dictionary` 里 NAMES[0] + DESCRIPTION */
function buildKeywords(data: JsonObject): string {
  const lines: string[] = ['# 关键词', ''];
  const dictionary = (data['Game Dictionary'] as JsonObject) ?? data;
  for (const [, value] of Object.entries(dictionary)) {
    const entry = value as JsonObject;
    if (typeof entry.DESCRIPTION !== 'string') continue;
    const names = Array.isArray(entry.NAMES) ? entry.NAMES.map((item) => strOf(item)) : [];
    const name = names.find((item) => /[\u4e00-\u9fff]/.test(item)) ?? names[0] ?? '';
    if (!name) continue;
    const desc = cleanText(entry.DESCRIPTION);
    lines.push(`## ${name}`);
    if (desc) lines.push(desc);
    lines.push('');
  }
  return lines.join('\n');
}

/** 角色：只保留 4 个可玩角色（NAMES[0] + TEXT[0] 简介） */
const PLAYABLE = new Set(['Ironclad', 'Silent', 'Defect', 'Watcher']);
function buildCharacters(data: JsonObject): string {
  const lines: string[] = ['# 角色', ''];
  for (const [key, value] of Object.entries(data)) {
    if (!PLAYABLE.has(key)) continue;
    const entry = value as JsonObject;
    const name = Array.isArray(entry.NAMES) ? strOf(entry.NAMES[0]) : '';
    const text = Array.isArray(entry.TEXT) ? joinAndClean(entry.TEXT[0]) : '';
    if (!name) continue;
    lines.push(`## ${name}`);
    if (text) lines.push(text);
    lines.push('');
  }
  return lines.join('\n');
}

function buildMarkdown(kind: string, data: JsonObject): string {
  switch (kind) {
    case 'cards':
      return buildCards(data);
    case 'relics':
      return buildRelics(data);
    case 'potions':
      return buildSimple(data, '药水');
    case 'monsters':
      return buildMonsters(data);
    case 'events':
      return buildEvents(data);
    case 'keywords':
      return buildKeywords(data);
    case 'powers':
      return buildSimple(data, '能力');
    case 'characters':
      return buildCharacters(data);
    case 'orbs':
      return buildSimple(data, '充能球');
    case 'stances':
      return buildSimple(data, '姿态');
    case 'blights':
      return buildSimple(data, '灾厄');
    default:
      return '';
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const out = resolve(options.out);
  await mkdir(out, { recursive: true });

  const tmp = join(tmpdir(), `sts-kb-${Date.now()}`);
  await mkdir(tmp, { recursive: true });

  try {
    console.log(`从 ${options.jar} 提取中文本地化 …`);
    await extractJson(options.jar, tmp);

    let ok = 0;
    for (const category of CATEGORIES) {
      const raw = await readFile(join(tmp, `${category.json}.json`), 'utf8').catch(() => '');
      if (!raw) {
        console.warn(`  ${category.json}.json 不存在，跳过`);
        continue;
      }
      let data: JsonObject;
      try {
        data = JSON.parse(raw) as JsonObject;
      } catch {
        console.warn(`  ${category.json}.json 解析失败，跳过`);
        continue;
      }
      const markdown = buildMarkdown(category.kind, data);
      const target = join(out, category.md);
      await writeFile(target, markdown, 'utf8');
      const count = (markdown.match(/^## /gm) ?? []).length;
      console.log(`  ${category.md}：${count} 条（${Math.round(markdown.length / 1024)}KB）`);
      ok += 1;
    }

    console.log(`\n完成：${ok}/${CATEGORIES.length} 类已生成 → ${out}`);
    console.log('下一步：跑 npm run kb:check 看检索效果（或直接重启机器人，启动时自动载入）');
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error('生成失败：', error);
  process.exitCode = 1;
});
