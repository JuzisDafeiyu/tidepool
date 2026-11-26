/**
 * SnowLuma 接口清单同步脚本
 *
 * 用途：
 *   从本地 SnowLuma 安装目录的 index.mjs 里抽取全部 OneBot v11 动作
 *   （defineAction / groupAction / groupUserAction），生成两份本地文件：
 *     - docs/snowluma-api.md   人读：按模块分组的接口表
 *     - src/onebot/actions.ts  代码可用：动作名 + 中文说明常量
 *
 * 用法：
 *   node scripts/snowluma-api.mjs
 *   node scripts/snowluma-api.mjs --source "D:/A大肥鱼/robot/SnowLuma/index.mjs"
 *   SNOWLUMA_MAIN=/path/to/index.mjs node scripts/snowluma-api.mjs
 *
 * 之所以不从文档站抓：文档站是运行时动作目录渲染出来的，本地 index.mjs 才是
 * 与你实际运行的版本逐字对应的权威来源，且离线、快速、可重复。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 候选的 SnowLuma 主文件路径，按优先级探测 */
const CANDIDATES = [
  process.argv.includes('--source')
    ? process.argv[process.argv.indexOf('--source') + 1]
    : undefined,
  process.env.SNOWLUMA_MAIN,
  'D:/A大肥鱼/robot/SnowLuma/index.mjs',
  join(ROOT, '..', 'SnowLuma', 'index.mjs'),
  join(ROOT, 'SnowLuma', 'index.mjs'),
].filter(Boolean);

const source = CANDIDATES.find((path) => existsSync(path));
if (!source) {
  console.error('找不到 SnowLuma 的 index.mjs，请用 --source 指定路径：');
  for (const path of CANDIDATES) console.error(`  尝试过：${path}`);
  process.exit(1);
}

const text = readFileSync(source, 'utf8');

/** 动作定义起始；各包装器的差别只是是否预置 group_id / user_id、是否为流式。
 *  注意有的数组写作 `var actions$6 = [defineAction({`（同一行），因此不锚定行首。 */
const START = /\b(defineAction|groupAction|groupUserAction|defineStreamAction)\(\{/g;

/** 每个定义块的起点（用于切分） */
const starts = [];
let match;
while ((match = START.exec(text)) !== null) {
  starts.push({ index: match.index, wrapper: match[1] });
}

/** 取出某个位置之前最近的 //#region 标记，并从里面解析出 actions/xxx.ts 的模块名 */
function regionAt(index) {
  const head = text.slice(0, index);
  const marker = head.lastIndexOf('//#region');
  if (marker < 0) return null;
  const line = head.slice(marker).split('\n', 1)[0] ?? '';
  const hit = /actions\/([A-Za-z0-9_.-]+)\.ts/.exec(line);
  return hit ? hit[1] : null;
}

/** 从定义块里取动作名（支持单个字符串与别名数组） */
function parseNames(block) {
  const single = /name:\s*"([^"]+)"/.exec(block);
  if (single) return [single[1]];
  const array = /name:\s*\[([\s\S]*?)\]/.exec(block);
  if (!array) return [];
  return [...array[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]);
}

/** 从定义块里取 summary / readOnly */
function parseMeta(block) {
  const summary = /summary:\s*"((?:[^"\\]|\\.)*)"/.exec(block);
  return {
    summary: summary ? summary[1] : '',
    readOnly: /readOnly:\s*true/.test(block),
    hasParams: /[ \t]params:\s*\{/.test(block),
  };
}

/** 是否为可直接作为 TS 对象键 / 类型的合法标识符 */
function isIdentifier(name) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

const actions = [];
for (let i = 0; i < starts.length; i += 1) {
  const { index, wrapper } = starts[i];
  const end = i + 1 < starts.length ? starts[i + 1].index : Math.min(text.length, index + 20_000);
  const block = text.slice(index, end);
  const names = parseNames(block);
  if (names.length === 0) continue;

  // 有的动作把别名写成 `.ocr_image` 这种带点前缀的形式（沿用旧生态习惯），
  // 优先挑一个合法的 JS 标识符当主名，其余进别名列，避免生成非法 TS 键。
  const [primary] = names.filter(isIdentifier);
  const chosen = primary ?? names[0];
  const aliases = names.filter((name) => name !== chosen);

  const meta = parseMeta(block);
  actions.push({
    name: chosen,
    aliases,
    summary: meta.summary,
    readOnly: meta.readOnly,
    hasParams: meta.hasParams,
    // groupAction / groupUserAction 会把群号（和 QQ 号）作为必填参数预置
    preset: wrapper === 'groupUserAction' ? ['group_id', 'user_id'] : wrapper === 'groupAction' ? ['group_id'] : [],
    module: regionAt(index) ?? 'other',
  });
}

// 同一动作可能被重复注册（别名指向同一实现），按主名去重保留首次出现
const seen = new Map();
for (const action of actions) {
  if (!seen.has(action.name)) seen.set(action.name, action);
}
const unique = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));

/** 模块名 → 中文小标题（只为可读性，未知模块回落到原名） */
const MODULE_TITLES = {
  info: '信息（账号 / 状态 / 能力查询）',
  message: '消息（发送 / 撤回 / 获取）',
  group: '群信息与群成员',
  'group-admin': '群管理（禁言 / 踢人 / 名片 / 头衔）',
  'group-file': '群文件与群相册',
  friend: '好友与陌生人',
  request: '请求处理（加好友 / 加群）',
  system: '系统（重启 / 心跳 / 版本）',
  extended: '扩展（装扮 / 收藏 / Ark / 点赞 / SSO 等）',
  'group-album': '群相册',
  'stream-file': '流式上传',
  'stream-download': '流式下载',
  qzone: 'QQ 空间',
  face: '系统表情',
  'system-face': '系统表情',
  other: '其它',
};

/** 本机器人（src/onebot/client.ts）当前实际调用的接口，单独列一份便于排查 */
const USED_ACTIONS = [
  ['send_group_msg', 'group_id, message, auto_escape?', '发群消息；message 为消息段数组'],
  ['send_private_msg', 'user_id, message, group_id?, auto_escape?', '发私聊消息；group_id 仅临时会话用'],
  ['delete_msg', 'message_id', '撤回消息'],
  ['get_group_member_info', 'group_id, user_id, no_cache?', '查群成员信息（名片 / 角色 / 入群时间）'],
  ['group_poke', 'group_id, user_id', '群内戳一戳'],
];

const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
const modules = [...new Set(unique.map((action) => action.module))].sort();

function cell(value) {
  return value.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

const md = [];
md.push('# SnowLuma 接口清单（本地快照）');
md.push('');
md.push(`> 自动生成，请勿手改。生成命令：\`npm run api:sync\``);
md.push(`> 来源：\`${source}\`（版本对齐当前运行实例）`);
md.push(`> 在线文档：https://snowluma.github.io/zh/docs/api`);
md.push(`> 生成时间：${stamp}　动作总数：${unique.length}`);
md.push('');
md.push('## 一、调用约定');
md.push('');
md.push('| 项目 | 值 |');
md.push('| --- | --- |');
md.push('| 协议 | OneBot v11（动作名与 HTTP 路径一致） |');
md.push('| 连接 | 正向 WebSocket `ws://127.0.0.1:3001/`；HTTP `http://127.0.0.1:3000/<动作名>` |');
md.push('| 鉴权 | `Authorization: Bearer <token>` 或 `?access_token=<token>` |');
md.push('| 请求 | `{ action, params, echo }`，本机器人按 `echo` 匹配响应 |');
md.push('| 应答 | `{ status, retcode, data, message, wording }`，只有 `retcode === 0` 算成功 |');
md.push('');
md.push('## 二、本机器人用到的接口');
md.push('');
md.push('`src/onebot/client.ts` 目前只会调用下面 5 个，其余接口为备查（需要新能力时从这里查名字，再用 `callApi` 调用）。');
md.push('');
md.push('| 接口 | 参数 | 用途 |');
md.push('| --- | --- | --- |');
for (const [name, params, usage] of USED_ACTIONS) md.push(`| \`${name}\` | \`${params}\` | ${usage} |`);
md.push('');
md.push('## 三、接口一览');
md.push('');

for (const moduleName of modules) {
  const list = unique.filter((action) => action.module === moduleName);
  md.push(`### ${MODULE_TITLES[moduleName] ?? moduleName}（${moduleName}.ts，${list.length} 个）`);
  md.push('');
  md.push('| 接口 | 别名 | 说明 | 预置参数 | 只读 |');
  md.push('| --- | --- | --- | --- | --- |');
  for (const action of list) {
    md.push(
      `| \`${action.name}\` | ${action.aliases.length ? action.aliases.map((a) => `\`${a}\``).join(' ') : '—'} | ${cell(action.summary) || '—'} | ${action.preset.join(' ') || '—'} | ${action.readOnly ? '是' : ''} |`,
    );
  }
  md.push('');
}

const docsDir = join(ROOT, 'docs');
mkdirSync(docsDir, { recursive: true });
writeFileSync(join(docsDir, 'snowluma-api.md'), `${md.join('\n')}\n`, 'utf8');

/** 生成给代码用的常量表：动作名 → 中文说明 */
const ts = [];
ts.push('/**');
ts.push(' * SnowLuma / OneBot v11 动作名清单（自动生成，请勿手改）');
ts.push(' *');
ts.push(` * 生成命令：npm run api:sync（来源：${source.replace(/\\/g, '/')}）`);
ts.push(` * 生成时间：${stamp}　共 ${unique.length} 个动作`);
ts.push(' * 在线文档：https://snowluma.github.io/zh/docs/api');
ts.push(' *');
ts.push(' * 用途：调用协议端接口时可直接引用键名（IDE 会补全 + 显示中文说明），');
ts.push(' * 例如 ONEBOT_ACTIONS.send_group_msg；不在表内的动作也允许直接传字符串。');
ts.push(' */');
ts.push('export const ONEBOT_ACTIONS = {');
for (const action of unique) {
  const note = action.summary ? ` /** ${action.summary.replace(/\*\//g, '* /')} */` : '';
  const key = isIdentifier(action.name) ? action.name : `'${action.name}'`;
  ts.push(`  ${key}: '${action.name}',${note}`);
}
ts.push('} as const;');
ts.push('');
ts.push('/** 清单内已知的动作名联合类型 */');
ts.push('export type OneBotActionName = keyof typeof ONEBOT_ACTIONS;');
ts.push('');
ts.push('/** 判断动作名是否在 SnowLuma 清单内（用于调用前快速校验 / 日志提示） */');
ts.push('export function isKnownAction(action: string): action is OneBotActionName {');
ts.push('  return Object.prototype.hasOwnProperty.call(ONEBOT_ACTIONS, action);');
ts.push('}');
ts.push('');

writeFileSync(join(ROOT, 'src', 'onebot', 'actions.ts'), ts.join('\n'), 'utf8');

console.log(`来源：${source}`);
console.log(`动作：${unique.length} 个（原始定义 ${actions.length} 条，含别名与重复注册）`);
console.log(`模块：${modules.length} 个 -> ${modules.join(', ')}`);
console.log(`已写入：docs/snowluma-api.md`);
console.log(`已写入：src/onebot/actions.ts`);
