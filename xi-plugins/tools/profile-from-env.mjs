/**
 * 从仓库 `.env` 生成 xi 档的 Cordis patch（`~/.dsh/profiles/xi/cordis.patch.yml`）。
 *
 * 为什么需要它：插件骨架的 `Config` 默认值很多是「模块顶层读 `process.env.XXX`」算出来的，
 * 而插件模块**可能比 xi-core 先被 import**——那一刻 `.env` 还没进 `process.env`，默认值就定成了
 * 关闭（20261103 实测：`DOC_READ_ENABLED=true` 写了却没生效）。把 `.env` 的值直接写成 patch 的
 * `config`，就不依赖 import 顺序；同时仓库里有一份，`~/.dsh` 被重建也不会丢。
 *
 * 做法：扫每个 `xi-plugins/<pkg>/index.js` 的 schema 字段，取它 `.default(...)` 里的
 * `process.env.XXX`，按字段类型（boolean / number / string）从 `.env` 转成同类型写进 config。
 *
 * 用法：
 *   node xi-plugins/tools/profile-from-env.mjs            # 只打印会生成什么
 *   node xi-plugins/tools/profile-from-env.mjs --write    # 写仓库副本 + 部署到 ~/.dsh（先备份）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from '../xi-core/lib/env.js';

/** schema 扫描与 preset-vs-oldenv.mjs 共用（实现在 lib/schema-env.mjs） */
import { scanSchema } from './lib/schema-env.mjs';

const REPO = path.resolve(import.meta.dirname, '../..');
const PLUGINS_DIR = path.join(REPO, 'xi-plugins');
const REPO_PATCH = path.join(PLUGINS_DIR, 'xi-bundle', 'profiles', 'xi.cordis.patch.yml');
const LIVE_PATCH = path.join(os.homedir(), '.dsh', 'profiles', 'xi', 'cordis.patch.yml');
const write = process.argv.includes('--write');

/** 手写、不参与生成的部分（模型路由 / 宿主插件的关闭项） */
const HANDWRITTEN = `# 汐（xi）profile —— 迁移期专用 patch 层。
# 手写段：模型路由 + 关掉宿主自带的收费搜索（用户 20261103 定：联网统一走 xi_web_*）。
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: baidu
    model: deepseek-v4.1-flash-1017
    reasoningEffort: high
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  config:
    default: xi
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      baidu:
        displayName: 百度千帆
        apiKeyEnv: BAIDU_API_KEY
        api: openai-completions
        baseURL: https://qianfan.baidubce.com/v2/tokenplan/personal
        models:
          - id: deepseek-v4.1-flash-1017
            name: deepseek-v4.1-flash-1017
            contextWindow: 1024000
            maxTokens: 384000
            input:
              - text
              - image
            reasoningEfforts:
              off: null
              high: high
# 宿主的 web_search / web_fetch 是收费接口，关掉；她用 xi_web_search / xi_web_fetch
- id: tool-web
  name: '@deepseek-ai/dsh-tool-web'
  config:
    search: false
    fetch: false
`;

function convert(value, type) {
  if (type === 'boolean') return String(value).toLowerCase() === 'true';
  if (type === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return value;
}

function yamlScalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const text = String(value);
  return JSON.stringify(text);
}

const envFile = path.join(REPO, '.env');
const env = parseEnv(fs.readFileSync(envFile, 'utf8')).values;

const packages = fs
  .readdirSync(PLUGINS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(PLUGINS_DIR, entry.name, 'index.js')))
  .map((entry) => entry.name)
  .sort();

/** @type {string[]} */
const blocks = [];
/** @type {string[]} */
const report = [];

for (const pkg of packages) {
  const source = fs.readFileSync(path.join(PLUGINS_DIR, pkg, 'index.js'), 'utf8');
  const fields = scanSchema(source);
  /** @type {string[]} */
  const configLines = [];
  for (const [field, { type, envKey }] of [...fields.entries()].sort()) {
    if (!(envKey in env)) continue;
    const raw = env[envKey];
    if (String(raw).trim() === '' && type !== 'string') continue;
    // 密钥类不落盘：写成 !!js 表达式，运行时从环境变量取（仓库里不能出现真 key）
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(envKey)) {
      configLines.push(`    ${field}: !!js process.env.${envKey} ?? ''`);
      report.push(`${pkg}.${field} = <来自 ${envKey}，不落盘>`);
      continue;
    }
    const value = convert(raw, type);
    if (value === null) continue;
    configLines.push(`    ${field}: ${yamlScalar(value)}`);
    report.push(`${pkg}.${field} = ${JSON.stringify(value)}（${envKey}）`);
  }
  if (configLines.length === 0) continue;
  blocks.push(`- id: ${pkg}\n  name: ${pkg}\n  config:\n${configLines.join('\n')}\n`);
}

const generated = `${HANDWRITTEN}
# == 自动生成：来自仓库 .env（\`node xi-plugins/tools/profile-from-env.mjs --write\` 重新生成，别手改）==
${blocks.join('\n')}`;

console.log(`扫到 ${packages.length} 个插件包；写入 ${report.length} 项配置：`);
for (const line of report) console.log(`  - ${line}`);

if (!write) {
  console.log('\n（预览；加 --write 才写仓库副本并部署到 ~/.dsh）');
  process.exit(0);
}

fs.mkdirSync(path.dirname(REPO_PATCH), { recursive: true });
fs.writeFileSync(REPO_PATCH, generated, 'utf8');
console.log(`\n✅ 仓库副本：${REPO_PATCH}`);

const liveDir = path.dirname(LIVE_PATCH);
fs.mkdirSync(liveDir, { recursive: true });
if (fs.existsSync(LIVE_PATCH)) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path.join(liveDir, `cordis.patch.${stamp}.bak.yml`);
  fs.copyFileSync(LIVE_PATCH, backup);
  console.log(`   旧 patch 备份：${backup}`);
}
fs.writeFileSync(LIVE_PATCH, generated, 'utf8');
console.log(`✅ 已部署：${LIVE_PATCH}`);