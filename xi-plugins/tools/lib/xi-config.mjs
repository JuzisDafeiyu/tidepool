// @ts-check
/**
 * 工具脚本共用的配置读取（doctor / seed-test / db-reset-test 都用这一份）。
 *
 * 插件运行时用的是 `export const Config`（Schemastery）+ 插件页写进 profile patch 的值；
 * 脚本没有 cordis 上下文，所以按同样的优先级**读同一批 patch 文件**：
 *
 *   插件默认值  <  xi-bundle patch  <  profile patch  <  .env（仅兼容旧机）
 *
 * 不准的话，doctor 就会报「配置和运行时不一致」——这比各自猜一份强。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** tools/lib -> 仓库根 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.resolve(HERE, '../..', '..');

/** YAML 标量：引号 / 布尔 / 数字 / 原样 */
export function parseValue(raw) {
  const text = String(raw).trim();
  if (!text) return '';
  if (/^(['"]).*\1$/.test(text)) return text.slice(1, -1);
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

/** 极简 .env 读取（宿主 cwd 不是仓库根，dotenv 不会自动加载） */
export function readEnvFile(file) {
  /** @type {Record<string,string>} */
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      out[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  } catch {
    /* 没有 .env 就是空 */
  }
  return out;
}

/**
 * 从 cordis patch 里抽 `- id: xxx` + 它自己的 `config:` 块。
 * 只认我们自己 patch 的这种写法，不引 YAML 解析器。
 *
 * @param {string} file
 * @returns {Array<{ id: string, config: Record<string, unknown> }>}
 */
export function readPatch(file) {
  /** @type {Array<{ id: string, config: Record<string, unknown> }>} */
  const entries = [];
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return entries;
  }

  /** @type {{ id: string, config: Record<string, unknown> } | null} */
  let current = null;
  let configIndent = -1;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = /** @type {RegExpMatchArray} */ (/^\s*/.exec(line))[0].length;

    const idMatch = /^\s*-\s*id:\s*([\w-]+)\s*$/.exec(line);
    if (idMatch) {
      current = { id: idMatch[1], config: {} };
      entries.push(current);
      configIndent = -1;
      continue;
    }
    if (!current) continue;

    if (/^\s*config:\s*\{\}\s*$/.test(line) || /^\s*config:\s*$/.test(line)) {
      configIndent = indent;
      continue;
    }

    if (configIndent >= 0 && indent > configIndent) {
      const kv = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(line);
      if (kv) {
        /*
         * 20261117：值后面跟行内注释（`dryRun: false   # 20261105 …`）时，原样丢给 parseValue
         * 会被当成字符串，`!== false` 就恒真 —— preflight 于是把「真发」的 dryRun 报成 true（假警报）。
         * 引号开头的值不剥（`"a # b"` 是正经值）；其余按「空白 + #」截断，跟 YAML 的行内注释规则一致。
         */
        const rawValue = kv[2];
        const value = /^['"]/.test(rawValue) ? rawValue : rawValue.replace(/\s+#.*$/, '');
        if (value !== '') current.config[kv[1]] = parseValue(value);
      }
      continue;
    }

    if (configIndent >= 0 && indent <= configIndent) configIndent = -1;
  }

  return entries;
}

/**
 * 合并三处来源，得到「运行时大概会用到的」配置。
 *
 * @param {{ repo?: string, profileDir?: string }} [options]
 * @returns {{ configs: Map<string, Record<string, unknown>>, origins: Map<string, Map<string, string>>, env: Record<string,string>, profileDir: string, sources: string[] }}
 */
export function loadConfig(options = {}) {
  const repo = options.repo ?? DEFAULT_REPO;
  const profileDir = options.profileDir ?? process.env.DSH_PROFILE_DIR ?? path.join(os.homedir(), '.dsh', 'profiles', 'desktop');

  const bundle = path.join(repo, 'xi-plugins', 'xi-bundle', 'cordis.patch.yml');
  /*
   * agent preset：真正决定「她那个 agent 里插件拿到什么 config」的那层。
   * 20261105 补：preflight 原来只读 bundle patch + profile patch，漏了这一层，
   * 于是 `xi-doc.enabled` 之类读成 bundle 的保守默认（false），跟运行时对不上。
   */
  const agentPreset = path.join(repo, 'xi-plugins', 'xi-bundle', 'profiles', 'xi.cordis.patch.yml');
  const profile = path.join(profileDir, 'cordis.patch.yml');
  const env = readEnvFile(path.join(repo, '.env'));

  /** @type {Map<string, Record<string, unknown>>} */
  const configs = new Map();
  /** 哪个文件给了这个字段（排障用：值对不上时先看它来自哪层） */
  /** @type {Map<string, Map<string, string>>} */
  const origins = new Map();
  /** @type {string[]} */
  const sources = [];
  for (const [file, label] of [
    [bundle, 'xi-bundle patch'],
    [agentPreset, 'agent preset'],
    [profile, 'profile patch'],
  ]) {
    if (!fs.existsSync(file)) continue;
    sources.push(label);
    for (const entry of readPatch(file)) {
      const prev = configs.get(entry.id) ?? {};
      configs.set(entry.id, { ...prev, ...entry.config });
      const origin = origins.get(entry.id) ?? new Map();
      for (const key of Object.keys(entry.config ?? {})) origin.set(key, label);
      origins.set(entry.id, origin);
    }
  }
  if (Object.keys(env).length > 0) sources.push('.env');

  return { configs, origins, env, profileDir, sources };
}

/**
 * 某个字段是哪一层给的（`xi-bundle patch` / `agent preset` / `profile patch`）。
 * @param {ReturnType<typeof loadConfig>} loaded
 * @param {string} id
 * @param {string} field
 * @returns {string}
 */
export function originOf(loaded, id, field) {
  return loaded.origins.get(id)?.get(field) ?? '插件默认';
}

/**
 * 记忆连接参数（与 `xi-memory` 的解析规则一致：插件配置 > .env > 默认值）。
 *
 * @param {ReturnType<typeof loadConfig>} loaded
 */
export function resolveMemory(loaded) {
  const cfg = loaded.configs.get('xi-memory') ?? {};
  const env = loaded.env;
  return {
    mongoUri:
      String(cfg.mongoUri ?? '').trim() || env.MONGODB_URI || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017',
    dbName: String(cfg.dbName ?? '').trim() || env.MONGODB_DB || process.env.MONGODB_DB || 'qq_bot',
    ownerId: String(cfg.ownerId ?? '').trim() || env.OWNER_QQ || process.env.OWNER_QQ || '',
    writeEnabled: cfg.writeEnabled === true,
    digestEnabled: cfg.digestEnabled === true,
    extractEvery: Number(cfg.extractEvery ?? 6),
    memoryTopK: Number(cfg.memoryTopK ?? 10),
    config: cfg,
  };
}
