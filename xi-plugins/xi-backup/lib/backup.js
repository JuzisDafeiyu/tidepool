// @ts-check
/**
 * 本地数据备份（照旧栈 src/backup/local.ts）
 *
 * 「她的一生」= 不可再生的那部分数据。盘坏了就不可逆，所以**只备不可再生的**：
 *   - 备：日记、知识库、待办、账本、喜好、能力时间线、心情状态、错误记录、
 *     手机记录（浏览去重 / 发送原文 / 玩耍流水 / 任务卡）与社交访问时间
 *   - **不备**：日志、dry-run 回执、tmp、备份自己（都能重建或本身就是备份）
 *
 * 与旧栈的差别：旧栈还导 Mongo（EJSON+JSONL）——dsh 里 xi-memory 连的是同一个库，
 * 但导出 Mongo 要单独的重活（游标 + ObjectId 还原），第一版先只备 `data/`。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/** 备份哪些子路径（相对 data/） */
const INCLUDE = [
  'journal',
  'knowledge',
  'money',
  'preferences',
  'capabilities',
  'persona',
  'experience', // 她做过什么：她自己活出来的日子，不可再生
  'errors',
  'todo.json',
  // 手机：看过的内容 / 发出去的原文 / 玩耍流水 / 他派的活（丢了就真没了；
  // `phone-replies.json` 不备——那只是 24 小时去重哈希，可重建）
  'phone',
  'phone-social.json',
];

/** 永远不备的（相对 data/） */
const EXCLUDE = new Set(['backups', 'xi-logs', 'xi-dryrun', 'tmp']);

/** `20261102` */
export function dayKey(now = new Date()) {
  const pad = (v) => String(v).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

/** `20261102-040000` */
export function stampOf(now = new Date()) {
  const pad = (v) => String(v).padStart(2, '0');
  return `${dayKey(now)}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * `20261102-040000` → Date；格式不对 / 日期非法返回 null。
 *
 * **必须回验**：`new Date(2026, 12, 40)` 不报错，会自动进位成 2027 年 2 月——
 * 不回验的话，目录里一个 `20261340-999999` 会被当成「以后刚备过」，然后备份再也不跑。
 */
export function parseStamp(id) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(String(id ?? ''));
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const date = new Date(y, mo - 1, d, h, mi, s);
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== mo - 1 ||
    date.getDate() !== d ||
    date.getHours() !== h ||
    date.getMinutes() !== mi ||
    date.getSeconds() !== s
  ) {
    return null;
  }
  return date;
}

export class LocalBackup {
  constructor(options) {
    this.dataRoot = options.dataRoot;
    this.dir = options.dir ?? path.join(options.dataRoot, 'backups');
    this.keep = Math.max(1, Number(options.keep ?? 7));
    this.logger = options.logger;
  }

  /** 跑一次备份，返回这次备份的 id 和大小 */
  async run(now = new Date()) {
    const id = stampOf(now);
    const target = path.join(this.dir, id);
    await fs.mkdir(target, { recursive: true });

    let copied = 0;
    let skipped = 0;
    for (const rel of INCLUDE) {
      const src = path.join(this.dataRoot, rel);
      const dest = path.join(target, rel);
      const stat = await fs.stat(src).catch(() => null);
      if (!stat) {
        skipped += 1;
        continue;
      }
      try {
        await fs.cp(src, dest, { recursive: true, force: true });
        copied += 1;
      } catch (error) {
        this.logger?.warn?.(`备份 ${rel} 失败：${String(error)}`);
        skipped += 1;
      }
    }

    // 顺手清掉超期份数
    const removed = await this.prune();
    const size = await dirSize(target);

    this.logger?.info?.(
      `备份完成：${id}（${copied} 项，${(size / 1024).toFixed(1)} KB）` +
        (removed.length ? `，清掉 ${removed.length} 份旧备份` : ''),
    );
    return { id, path: target, copied, skipped, size, removed };
  }

  /** 列出所有备份（新→旧） */
  async list() {
    let entries = [];
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const out = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const at = parseStamp(entry.name);
      if (!at) continue; // 名字不合法的目录直接不认
      const full = path.join(this.dir, entry.name);
      out.push({ id: entry.name, at, size: await dirSize(full) });
    }
    return out.sort((a, b) => b.at.getTime() - a.at.getTime());
  }

  /** 最近一份（没有返回 null） */
  async latest() {
    const all = await this.list();
    return all[0] ?? null;
  }

  /** 只留最近 keep 份，返回真的删掉的 id */
  async prune() {
    const all = await this.list();
    const drop = all.slice(this.keep);
    const removed = [];
    for (const item of drop) {
      try {
        await fs.rm(path.join(this.dir, item.id), { recursive: true, force: true });
        removed.push(item.id);
      } catch (error) {
        this.logger?.warn?.(`删旧备份 ${item.id} 失败：${String(error)}`);
      }
    }
    return removed;
  }

  /** 今天备过没（看最新一份的日期，不看内存标记——重启不会丢） */
  async backedUpToday(now = new Date()) {
    const latest = await this.latest();
    if (!latest) return false;
    return dayKey(latest.at) === dayKey(now);
  }

  /** 备份目录里哪些不该有（自检用） */
  static excluded() {
    return [...EXCLUDE];
  }
}

/** 目录大小（递归） */
async function dirSize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else total += (await fs.stat(full).catch(() => null))?.size ?? 0;
  }
  return total;
}
