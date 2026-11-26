// @ts-check
/**
 * 待办存储（等价搬自旧栈 src/todo/store.ts）
 *
 * 「想做的事」不是「任务」：她自己增删、做不做由她定。
 * - done 之后**保留 1 天**再清（防「没做完就点完成」）；
 * - `dueAt` 可选，过期很久的会在注入时提示「这是很久以前的事了」。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/** done 之后保留多久可恢复 */
const DONE_KEEP_MS = 24 * 60 * 60 * 1000;
/** 注入时最多列几条 */
const HINT_MAX = 8;
/** 超过这个天数没做，注入时提示「很久以前」 */
const STALE_DAYS = 30;

/** 本地日期 YYYY-MM-DD（注入时按本地时区显示，不用 UTC，跨时区会差一天） */
function dayKey(date) {
  const pad = (v) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export class TodoStore {
  constructor(options) {
    this.file = options.file;
    this.logger = options.logger;
    this.items = [];
  }

  async init() {
    let raw = null;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch {
      /* 没有文件 = 空清单 */
    }

    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.items = parsed
            .filter((item) => item && typeof item === 'object')
            .map((item) => ({
              id: String(item.id ?? randomUUID()),
              title: String(item.title ?? ''),
              detail: String(item.detail ?? ''),
              status: item.status === 'done' || item.status === 'dropped' ? item.status : 'open',
              dueAt: typeof item.dueAt === 'number' ? item.dueAt : undefined,
              createdAt: Number(item.createdAt ?? Date.now()),
              updatedAt: Number(item.updatedAt ?? Date.now()),
              doneAt: typeof item.doneAt === 'number' ? item.doneAt : undefined,
            }));
        }
      } catch (error) {
        // 坏文件先挪走：待办可以重建，但要说一声，别让人以为「自己全删了」
        const backup = `${this.file}.corrupt-${Date.now()}`;
        await fs.rename(this.file, backup).catch(() => {});
        this.logger?.error?.(`待办文件损坏，已备份到 ${backup}，从空清单开始：${String(error)}`);
      }
    }
    this.prune();
  }

  /** 记一条待办 */
  add(title, detail = '', dueAt) {
    const now = Date.now();
    const item = {
      id: randomUUID(),
      title: String(title ?? '').trim(),
      detail: String(detail ?? '').trim(),
      status: 'open',
      dueAt,
      createdAt: now,
      updatedAt: now,
    };
    this.items.push(item);
    void this.persist();
    return item;
  }

  /** 看还没做的（可按状态） */
  list(status = 'open') {
    return this.items.filter((item) => item.status === status);
  }

  /** 按 id 或 id 前缀找 */
  find(idOrPrefix) {
    const key = String(idOrPrefix ?? '').trim();
    if (!key) return null;
    return this.items.find((item) => item.id === key) ?? this.items.find((item) => item.id.startsWith(key)) ?? null;
  }

  /** 做完：标记 done（保留 1 天可恢复） */
  done(idOrPrefix) {
    const item = this.find(idOrPrefix);
    if (!item || item.status !== 'open') return null;
    const now = Date.now();
    item.status = 'done';
    item.doneAt = now;
    item.updatedAt = now;
    void this.persist();
    return item;
  }

  /** 不想做了：删掉（她自己的选择权） */
  drop(idOrPrefix) {
    const item = this.find(idOrPrefix);
    if (!item) return null;
    item.status = 'dropped';
    item.updatedAt = Date.now();
    void this.persist();
    return item;
  }

  /** 清掉 done / dropped 超过保留期的（软删转物理删） */
  prune() {
    const now = Date.now();
    const before = this.items.length;
    this.items = this.items.filter((item) => {
      if (item.status === 'open') return true;
      const at = item.doneAt ?? item.updatedAt;
      return now - at < DONE_KEEP_MS;
    });
    if (this.items.length !== before) void this.persist();
  }

  /** 注入用的清单文本（没有则空串） */
  renderHint() {
    const open = this.list('open');
    if (open.length === 0) return '';

    const now = Date.now();
    const lines = open.slice(0, HINT_MAX).map((item) => {
      const stale =
        now - item.createdAt > STALE_DAYS * 24 * 60 * 60 * 1000 ? '（这是很久以前的事了）' : '';
      const due = item.dueAt ? `（想 ${dayKey(new Date(item.dueAt))} 前做）` : '';
      const detail = item.detail ? `：${item.detail}` : '';
      return `- [${item.id.slice(0, 8)}] ${item.title}${detail}${due}${stale}`;
    });

    const more = open.length > HINT_MAX ? `\n（还有 ${open.length - HINT_MAX} 条没列出来）` : '';
    return `【你的待办（想做就做，不想做也行；手上有活先干完手头的）】\n${lines.join('\n')}${more}`;
  }

  /** 原子写：写到一半挂掉不会留下半截 JSON */
  async persist() {
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.items, null, 2), 'utf8');
      await fs.rename(tmp, this.file);
    } catch {
      /* 落盘失败不影响内存状态 */
    }
  }
}
