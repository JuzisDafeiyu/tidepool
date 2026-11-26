// @ts-check
/**
 * PowerShell 桥（等价搬自旧栈 `src/pc/powershell.ts`）
 *
 * Windows 侧的动作全部交给插件自带的 `scripts/pc-agent.ps1`：
 * Node 只负责传参、解析 JSON，不在这里拼命令，避免转义与注入问题。
 * 脚本随插件走（不依赖 `src/`），沙盒里 `repoRoot` 指向临时目录也能用。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 脚本返回的 JSON：成功与否 + 各动作自己的字段 */
/** @typedef {{ok:boolean, error?:string, [key:string]:unknown}} PcScriptResult */

/**
 * 定位脚本：配置留空就用插件自带的那份；配了就按相对插件目录 / 绝对路径解析。
 * @param {string} [configured]
 * @returns {string}
 */
export function resolvePcScript(configured) {
  const custom = String(configured ?? '').trim();
  const file = custom
    ? path.isAbsolute(custom)
      ? custom
      : path.resolve(HERE, '..', custom)
    : path.resolve(HERE, '..', 'scripts', 'pc-agent.ps1');
  if (!fs.existsSync(file)) {
    throw new Error(`找不到 Windows 动作脚本：${file}`);
  }
  return file;
}

/**
 * 执行一个 Windows 动作
 * @param {string} action 脚本里的动作名
 * @param {Record<string, string|number|undefined>} args 传给脚本的参数（键名对应 -X / -Text 等）
 * @param {{timeoutMs:number, logger:any, scriptPath?:string}} options 超时、日志与脚本位置
 * @returns {Promise<PcScriptResult>}
 */
export async function runPcScript(action, args, options) {
  const script = resolvePcScript(options.scriptPath);
  const argv = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
    '-Action',
    action,
  ];

  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === '') continue;
    argv.push(`-${key}`, String(value));
  }

  /** @type {string} */
  let stdout;
  try {
    const result = await run('powershell.exe', argv, {
      timeout: options.timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    });
    stdout = result.stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.logger?.warn?.(`Windows 动作失败（${action}）：${message}`);
    return { ok: false, error: message };
  }

  const parsed = parseLastJson(stdout);
  if (!parsed) {
    const preview = stdout.trim().slice(0, 200);
    options.logger?.warn?.(`Windows 动作返回了非 JSON（${action}）：${preview}`);
    return { ok: false, error: `脚本没有返回 JSON：${preview || '（空输出）'}` };
  }

  if (parsed.ok !== true && parsed.error) {
    options.logger?.warn?.(`Windows 动作报告失败（${action}）：${parsed.error}`);
  }
  return parsed;
}

/**
 * 取最后一个 JSON 行：脚本里 PowerShell 自己可能先打点别的东西
 * @param {string} stdout
 * @returns {PcScriptResult|null}
 */
function parseLastJson(stdout) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch {
      // 继续往前找
    }
  }
  return null;
}