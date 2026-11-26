// @ts-check
/**
 * 读仓库根的 `.env`（旧栈靠 dotenv，新栈原来**根本不读**——20261103 才发现：
 * `STEAM_API_KEY` / `MUSIC_ENABLED` 这些明明写在 `.env` 里，新栈却一直是「没配」。
 *
 * 口径：
 *   - **只补缺**：已经存在的 `process.env` 一律不动（命令行 / 宿主显式设置优先）；
 *   - 值支持 `'...'` / `"..."`；`#` 注释、`export ` 前缀、CRLF、行尾空白都处理；
 *   - **不做变量展开**（`${X}` 原样保留）——迁移期保持简单，旧栈 dotenv 也不展开；
 *   - 解析失败只记一条 warn，不抛：一个坏行不该让整个插件加载不起来。
 */
import fs from 'node:fs';

/**
 * @param {string} text
 * @returns {{ values: Record<string, string>, badLines: number }}
 */
export function parseEnv(text) {
  /** @type {Record<string, string>} */
  const values = {};
  let badLines = 0;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = body.indexOf('=');
    if (eq <= 0) {
      badLines += 1;
      continue;
    }
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      badLines += 1;
      continue;
    }
    let value = body.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      // 没加引号时，行尾的 `# 注释` 才算注释（值里带 # 的部分保留）
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    values[key] = value;
  }
  return { values, badLines };
}

/**
 * 把 `.env` 补进 `env`（只补缺）。
 * @param {{
 *   file: string,
 *   env?: NodeJS.ProcessEnv,
 *   readFile?: (file: string) => string,
 *   logger?: { info?: (t: string) => void, warn?: (t: string) => void }
 * }} options
 */
export function loadEnvFile(options) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? {};
  let text = '';
  try {
    text = options.readFile
      ? options.readFile(options.file)
      : // 同步读：这个动作必须在任何插件读取 process.env 之前完成
        String(fs.readFileSync(options.file, 'utf8'));
  } catch {
    return { found: false, loaded: [], kept: [] };
  }

  const { values, badLines } = parseEnv(text);
  /** @type {string[]} */
  const loaded = [];
  /** @type {string[]} */
  const kept = [];
  for (const [key, value] of Object.entries(values)) {
    if (env[key] !== undefined && env[key] !== '') {
      kept.push(key);
      continue;
    }
    env[key] = value;
    loaded.push(key);
  }
  if (badLines > 0) logger.warn?.(`.env 里有 ${badLines} 行看不懂，已跳过`);
  return { found: true, loaded, kept };
}