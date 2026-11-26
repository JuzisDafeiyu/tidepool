// @ts-check
/**
 * 从插件 schema 里读出「字段 → 环境变量名」——`profile-from-env.mjs` 与
 * `preset-vs-oldenv.mjs` 共用这一份，避免两处正则慢慢跑偏。
 *
 * 认两种写法：
 *   a) `field: z.boolean().default(process.env.XXX === 'true')`  —— 直接读 env（xi-doc 这批）
 *   b) `field: z.boolean().default(DEFAULTS.field)`，而 DEFAULTS 里
 *      `field: envBool('XXX_ENABLED', false)`                —— 新插件（xi-mc / xi-pc …）
 */
import fs from 'node:fs';
import path from 'node:path';

export function scanSchema(source) {
  /** @type {Map<string, {type:string, envKey:string}>} */
  const fields = new Map();

  /** @type {Map<string, {type:string, envKey:string}>} */
  const defaults = new Map();
  const DEFAULTS_TYPE = { Bool: 'boolean', Flag: 'boolean', Str: 'string', Num: 'number', Number: 'number', Int: 'number' };
  for (const match of source.matchAll(/(\w+):\s*env(Bool|Flag|Str|Num|Number|Int)\(\s*'([A-Z][A-Z0-9_]*)'/g)) {
    defaults.set(match[1], { type: DEFAULTS_TYPE[match[2]], envKey: match[3] });
  }

  const lines = source.split(/\r?\n/);
  /** @type {{name:string, buffer:string[], type:string} | null} */
  let current = null;

  const flush = () => {
    if (!current) return;
    const text = current.buffer.join('\n');
    const type = /\.boolean\(/.test(text) ? 'boolean' : /\.number\(/.test(text) ? 'number' : /\.string\(/.test(text) ? 'string' : '';
    const direct = /process\.env\.([A-Z][A-Z0-9_]*)/.exec(text);
    const viaDefaults = /\.default\(\s*DEFAULTS\.(\w+)/.exec(text);
    if (direct) fields.set(current.name, { type: type || 'string', envKey: direct[1] });
    else if (viaDefaults && defaults.has(viaDefaults[1])) {
      const hit = defaults.get(viaDefaults[1]);
      fields.set(current.name, { type: hit.type || type || 'string', envKey: hit.envKey });
    }
    current = null;
  };

  for (const line of lines) {
    const start = /^\s{2}([A-Za-z][A-Za-z0-9_]*):\s*z\s*(.*)$/.exec(line);
    if (start) {
      flush();
      current = { name: start[1], buffer: [line], type: '' };
      if (/\.default\(/.test(line)) flush();
      continue;
    }
    if (current) {
      current.buffer.push(line);
      if (/\.default\(/.test(line)) flush();
      if (/^\s{2}\}/.test(line)) current = null;
    }
  }
  flush();
  return fields;
}

/** 扫一个插件目录：包名 → 字段表 */
export function scanPlugins(pluginsDir) {
  /** @type {Map<string, Map<string, {type:string, envKey:string}>>} */
  const out = new Map();
  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(pluginsDir, entry.name, 'index.js');
    if (!fs.existsSync(file)) continue;
    try {
      out.set(entry.name, scanSchema(fs.readFileSync(file, 'utf8')));
    } catch {
      /* 坏文件跳过，别让审计整个挂掉 */
    }
  }
  return out;
}