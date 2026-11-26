#!/usr/bin/env node
// @ts-check
/**
 * 对账：**运行时 preset 的开关** vs **旧栈 `.env` 缺失时的默认值**
 *
 * 背景（20261105）：profile 的 `xi.cordis.patch.yml` 是从 `.env` 生成的。如果它是在家里那台
 * 用「他那份 .env」生成的，再被带到公司这台（没有 `.env`），那**家里打开的开关会在这台也开着**；
 * 而旧栈在公司这台因为没 `.env`，走的是默认值。两边行为就不等价了。
 *
 * 这条工具只读、不改任何东西：把每个 preset 条目里的字段，经插件 schema 映射回环境变量名，
 * 再去 `src/config.ts` 找旧栈同名的默认值，打印「preset 值 / 旧栈默认值 / 一致吗」。
 *
 *   node xi-plugins/tools/preset-vs-oldenv.mjs          # 只打印差异 + 统计
 *   node xi-plugins/tools/preset-vs-oldenv.mjs --all    # 连一致的一起打印
 *
 * 判据提醒：**默认值基线不是「他想要的」，是「一台没有 .env 的旧栈会怎样」**。
 * 不一致不等于错——可能是他在家里 .env 里特意开的；这类要由他拍板是「两机各自不同」还是「统一」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanPlugins } from './lib/schema-env.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const PLUGINS_DIR = path.join(REPO, 'xi-plugins');
const PRESET = path.join(PLUGINS_DIR, 'xi-bundle', 'profiles', 'xi.cordis.patch.yml');
const OLD_CONFIG = path.join(REPO, 'src', 'config.ts');
const showAll = process.argv.includes('--all');

/** 旧栈 `envBool('X', false)` / `envInt('X', 5)` 这类默认值 */
function oldDefaults(source) {
  /** @type {Map<string, {value: any, kind: string}>} */
  const out = new Map();
  for (const m of source.matchAll(/env(Bool|Int|Num|Number|Str)\(\s*'([A-Z][A-Z0-9_]*)'\s*,\s*([^)]*)\)/g)) {
    const kind = m[1];
    let raw = m[3].trim();
    let value;
    if (kind === 'Bool') value = raw === 'true';
    else if (kind === 'Str') value = raw.replace(/^['"]|['"]$/g, '');
    else {
      // 旧栈用数字分隔符写默认值（`60_000`），不剥掉会变成 NaN
      const n = Number(raw.replace(/_/g, ''));
      value = Number.isFinite(n) ? n : raw;
    }
    if (!out.has(m[2])) out.set(m[2], { value, kind });
  }
  return out;
}

/** 极简 YAML：只认 `- id:` / `  name:` / `  config:` / `    field: value` 这一种形状 */
function parsePreset(text) {
  /** @type {{id:string, fields:Map<string,string>}[]} */
  const entries = [];
  /** @type {{id:string, fields:Map<string,string>} | null} */
  let current = null;
  let inConfig = false;
  for (const line of text.split(/\r?\n/)) {
    const entry = /^- id:\s*(\S+)/.exec(line);
    if (entry) {
      current = { id: entry[1], fields: new Map() };
      entries.push(current);
      inConfig = false;
      continue;
    }
    if (!current) continue;
    if (/^\s*config:\s*$/.test(line)) {
      inConfig = true;
      continue;
    }
    if (/^\S/.test(line) && !line.startsWith('-')) {
      inConfig = false;
      continue;
    }
    if (!inConfig) continue;
    const kv = /^\s{4}([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let raw = kv[2].trim();
    if (raw === '') continue; // 嵌套结构（对象/数组）不在这条工具的范围里
    // !!js 表达式：运行时才算，这里标出来不算不一致
    if (raw.startsWith('!!js')) {
      current.fields.set(kv[1], '<!!js>');
      continue;
    }
    raw = raw.replace(/^["']|["']$/g, '');
    current.fields.set(kv[1], raw);
  }
  return entries;
}

function same(a, b) {
  if (a === b) return true;
  if (typeof b === 'boolean') return String(a) === String(b);
  if (typeof b === 'number') {
    const n = Number(a);
    return Number.isFinite(n) && n === b;
  }
  return false;
}

const presets = parsePreset(fs.readFileSync(PRESET, 'utf8'));
const fieldsByPkg = scanPlugins(PLUGINS_DIR);
const old = oldDefaults(fs.readFileSync(OLD_CONFIG, 'utf8'));

let checked = 0;
let mismatched = 0;
let unknown = 0;
const rows = [];

for (const entry of presets) {
  const schema = fieldsByPkg.get(entry.id);
  if (!schema) continue;
  for (const [field, raw] of entry.fields) {
    const mapped = schema.get(field);
    if (raw === '<!!js>') {
      unknown += 1;
      if (showAll) rows.push({ pkg: entry.id, field, preset: raw, env: mapped?.envKey ?? '?', oldValue: '', state: '跳过' });
      continue;
    }
    if (!mapped) {
      unknown += 1;
      if (showAll) rows.push({ pkg: entry.id, field, preset: raw, env: '（schema 无映射）', oldValue: '', state: '跳过' });
      continue;
    }
    const base = old.get(mapped.envKey);
    if (!base) {
      unknown += 1;
      if (showAll) rows.push({ pkg: entry.id, field, preset: raw, env: mapped.envKey, oldValue: '（旧栈无此项）', state: '跳过' });
      continue;
    }
    checked += 1;
    const ok = same(raw, base.value);
    if (!ok) mismatched += 1;
    if (!ok || showAll) {
      rows.push({ pkg: entry.id, field, preset: raw, env: mapped.envKey, oldValue: JSON.stringify(base.value), state: ok ? '一致' : '**不同**' });
    }
  }
}

if (rows.length === 0) console.log('没有可对比的开关：要么 preset 空，要么旧栈没有同名项。');
else {
  const width = Math.max(...rows.map((r) => r.env.length), 4);
  for (const r of rows) {
    console.log(`${r.state.padEnd(6)} ${r.pkg}.${r.field.padEnd(22)} ${r.env.padEnd(width)} preset=${r.preset} 旧栈默认=${r.oldValue}`);
  }
}

console.log(`\n对比 ${checked} 项，不同 ${mismatched} 项，跳过 ${unknown} 项（无映射 / 旧栈无此项 / !!js 运行时取）。`);
if (!showAll && mismatched === 0) console.log('（只看差异；加 --all 看全部）');