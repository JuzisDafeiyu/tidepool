// @ts-check
/**
 * 审计流水（等价搬自旧栈 `src/pc/audit.ts` 的本地 JSONL 那一半）
 *
 * 旧栈还双写 Mongo `exec_logs`；新栈还没有对应的记录层，这一批只写本地
 * `data/pc/audit/YYYY-MM-DD.jsonl`——出问题照样有得查，也不依赖数据库。
 *
 * 输入内容一律打码：输入框里可能是密码、聊天内容、搜索词，只留动作与字数。
 */
import fs from 'node:fs/promises';
import { join } from 'node:path';

/**
 * @typedef {{time:string, sessionId:string, action:string, args?:Record<string,unknown>, success:boolean, detail?:string, durationMs?:number}} PcAuditEntry
 */

export class PcAudit {
  /**
   * @param {{cfg:any, logger:any}} options
   */
  constructor(options) {
    this.cfg = options.cfg;
    this.logger = options.logger;
    this.ready = false;
  }

  /**
   * 写一条；失败只记日志，绝不影响动作本身
   * @param {Omit<PcAuditEntry, 'time'>} entry
   */
  async write(entry) {
    if (this.cfg.auditEnabled !== true) return;

    try {
      if (!this.ready) {
        await fs.mkdir(this.cfg.auditDir, { recursive: true });
        this.ready = true;
      }
      const line = JSON.stringify({
        time: new Date().toISOString(),
        ...entry,
        args: redactArgs(entry.args),
      });
      await fs.appendFile(join(this.cfg.auditDir, `${formatDay(new Date())}.jsonl`), `${line}\n`, 'utf8');
    } catch (error) {
      this.logger?.warn?.(`电脑动作审计写入失败：${String(error)}`);
    }
  }

  /** 清理过期审计与截图；启动时跑一次即可 */
  async cleanup() {
    const cutoff = Date.now() - Number(this.cfg.auditKeepDays) * 24 * 60 * 60 * 1000;
    await cleanDir(this.cfg.auditDir, cutoff, this.logger);
    await cleanDir(this.cfg.shotDir, cutoff, this.logger);
  }
}

/**
 * 输入内容不落原文
 * @param {Record<string, unknown>|undefined} args
 */
function redactArgs(args) {
  if (!args) return undefined;
  /** @type {Record<string, unknown>} */
  const copy = {};
  for (const [key, value] of Object.entries(args)) {
    if ((key === 'text' || key === 'value') && typeof value === 'string') {
      copy[key] = `[${value.length} chars]`;
      continue;
    }
    copy[key] = value;
  }
  return copy;
}

/** 删除目录里超过保留期的文件（只看文件，不递归） */
async function cleanDir(dir, cutoff, logger) {
  /** @type {string[]} */
  let names = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }

  for (const name of names) {
    const path = join(dir, name);
    try {
      const info = await fs.stat(path);
      if (info.isFile() && info.mtimeMs < cutoff) {
        await fs.unlink(path);
      }
    } catch {
      // 单个文件失败不影响其它
    }
  }

  if (names.length > 0) logger?.debug?.(`审计清理完成：${dir}`);
}

/** YYYY-MM-DD（本地时区） @param {Date} date */
function formatDay(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}