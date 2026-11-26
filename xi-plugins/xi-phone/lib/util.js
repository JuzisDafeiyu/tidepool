// @ts-check
/**
 * 小工具：原子写、日期键、人话时间、串行队列。
 *
 * 逐条照旧栈 `src/core/json-file.ts` / `src/core/time.ts` / `src/core/serial-queue.ts` 的口径，
 * 只把「路径靠 process.cwd()」换成由调用方传入的绝对路径（宿主 cwd 不是仓库根）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 每个文件一条写链：同一文件的写按调用顺序排队 */
const chains = new Map();

/**
 * 串行队列：失败不挡后面的
 * @param {string} file
 * @param {() => Promise<void>} task
 * @returns {Promise<void>}
 */
function enqueue(file, task) {
  const previous = chains.get(file) ?? Promise.resolve();
  const next = previous.then(task, task);

  chains.set(file, next);
  void next
    .finally(() => {
      if (chains.get(file) === next) chains.delete(file);
    })
    .catch(() => undefined);

  return next;
}

/**
 * 原子写文本：tmp + rename + 同文件串行
 * @param {string} file
 * @param {string} content
 * @returns {Promise<void>}
 */
export function writeTextAtomic(file, content) {
  return enqueue(file, async () => {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, file);
  });
}

/**
 * 原子写 JSON（末尾带换行）
 * @param {string} file
 * @param {unknown} value
 * @param {number} [space]
 * @returns {Promise<void>}
 */
export function writeJsonAtomic(file, value, space = 2) {
  return writeTextAtomic(file, `${JSON.stringify(value, null, space)}\n`);
}

/**
 * 读 JSON；不存在 / 解析失败都返回 null（调用方自己决定要不要记日志）
 * @param {string} file
 * @returns {Promise<unknown>}
 */
export async function readJsonFile(file) {
  try {
    const raw = await readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * `YYYYMMDD`（本地时区，跨零点归到当天）
 * @param {number} [at]
 * @returns {string}
 */
export function dayKey(at = Date.now()) {
  const date = new Date(at);
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${date.getFullYear()}${month}${day}`;
}

const pad = (/** @type {number} */ value) => String(value).padStart(2, '0');

/**
 * 「10月18日 21:30」
 * @param {Date} date
 * @param {Date} [now]
 * @returns {string}
 */
export function formatStamp(date, now = new Date()) {
  const prefix = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`;
  return `${prefix}${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 「21:30」
 * @param {Date} date
 * @returns {string}
 */
export function formatClock(date) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 距上次多久（人话；她要的是时间感，不是时间戳）
 * @param {number} ms
 * @returns {string}
 */
export function describeAge(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `大约 ${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `大约 ${hours} 小时前`;
  return `大约 ${Math.floor(hours / 24)} 天前`;
}

/**
 * 睡一会儿
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 单飞串行队列：同一台设备上的命令严格串行，失败不阻断下一个
 */
export class SerialQueue {
  constructor() {
    /** @type {Promise<unknown>} */
    this.tail = Promise.resolve();
    /** @type {string | null} */
    this.active = null;
  }

  /** 当前正在跑的任务标签（日志用） */
  get current() {
    return this.active;
  }

  /**
   * @param {string} label
   * @param {() => Promise<unknown>} task
   * @returns {Promise<unknown>}
   */
  run(label, task) {
    const execute = async () => {
      this.active = label;
      try {
        return await task();
      } finally {
        this.active = null;
      }
    };

    const result = this.tail.then(execute, execute);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/** shell 单引号包裹，内部单引号按 POSIX 规则转义 */
export function quote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}