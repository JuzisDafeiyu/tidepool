// @ts-check
/**
 * 续玩进度（play-session，等价搬自旧栈 `src/play/session.ts`）
 *
 * 她自己的时间「玩到哪了」落盘，重启后能接上：在玩什么 / 第几轮 / 最近一步 / 关键事件。
 * 只存摘要，不存整个对话（对话在 messages 里）。
 *
 * 三条旧栈趟出来的规矩，原样保留：
 *   1. **内容没变就不落盘**——她连着发呆几轮，`lastStep` 都是「发了会儿呆」，不必每轮写一次文件；
 *      内存里的轮次照常递增，只是盘上不重复写同一份。发呆合并成一条，不是攒着不记。
 *   2. **收工不清空**——保留记录、写上「下次想干嘛」与收工时间；下次没说就留上次说的那条。
 *   3. **坏了不崩**——JSON 读坏先把原文件挪成 `*.corrupt-*`，当作没在玩，并留一条错。
 */
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const DEFAULT_FILE = 'data/play-session.json';
const MAX_EVENTS = 5;

/** 相对时间：今天 / 昨天 / 前天 / N 天前（给她说「上次」用） */
export function relativeDay(at, now = new Date()) {
  const ts = at instanceof Date ? at.getTime() : Number(at);
  if (!Number.isFinite(ts)) return '';
  const startOf = (/** @type {Date} */ d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(new Date(ts))) / 86_400_000);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days === 2) return '前天';
  if (days < 30) return `${days} 天前`;
  return `${Math.round(days / 30)} 个月前`;
}

/**
 * @param {{ file?:string, logger?:any, onEvent?: (text:string) => boolean|void }} [options]
 */
export function createPlaySession(options = {}) {
  const log = options.logger ?? { error: () => {}, warn: () => {}, info: () => {} };
  let file = options.file && options.file.trim() ? options.file.trim() : DEFAULT_FILE;
  /** @type {((text:string)=>boolean|void)|null} */
  let onEvent = options.onEvent ?? null;
  /** 经历层还没起来时先攒着（旧栈由启动处注入，不存在这个空窗） */
  /** @type {string[]} */
  let pendingEvents = [];

  /** @type {any} */
  let cache = null;
  let loaded = false;

  /** 试着把攒着的事件送出去；送出去一条就少一条 */
  function flushEvents() {
    if (!onEvent || pendingEvents.length === 0) return 0;
    let sent = 0;
    while (pendingEvents.length > 0) {
      try {
        const ok = onEvent(pendingEvents[0]);
        if (ok === false) break; // 下游还没准备好，留着下次
      } catch {
        break;
      }
      pendingEvents.shift();
      sent += 1;
    }
    return sent;
  }

  async function persist() {
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      await writeFile(tmp, JSON.stringify(cache, null, 2), 'utf8');
      await rename(tmp, file);
    } catch {
      // 落盘失败不影响内存状态
    }
  }

  return {
    /** 改落盘路径（改完要重新 load） */
    configure(nextFile, hooks = {}) {
      const text = String(nextFile ?? '').trim();
      if (text) file = text;
      if (hooks.onEvent) onEvent = hooks.onEvent;
      loaded = false;
      cache = null;
    },

    /** 记「有意义的事」写到哪（经历层），不注入就什么都不发生 */
    setEventSink(fn) {
      onEvent = fn;
      // 换/接上下游时，把之前攒着的事件补送出去
      flushEvents();
    },

    /** 手动补送攒下的事件（宿主起来晚时用；返回这次送出几条） */
    flushEvents() {
      return flushEvents();
    },

    /** 还攒着几条没送出去（自检 / 排障用） */
    pendingCount() {
      return pendingEvents.length;
    },

    /** 启动时读回进度（重启后接着玩） */
    async load() {
      if (loaded) return cache;
      loaded = true;

      let raw = null;
      try {
        raw = await readFile(file, 'utf8');
      } catch {
        return null; // 没有文件 = 没在玩
      }

      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.what === 'string') {
          cache = {
            what: parsed.what,
            round: Number(parsed.round ?? 0),
            lastStep: String(parsed.lastStep ?? ''),
            events: Array.isArray(parsed.events) ? parsed.events.slice(0, MAX_EVENTS) : [],
            updatedAt: Number(parsed.updatedAt ?? 0),
            ...(typeof parsed.goal === 'string' && parsed.goal ? { goal: parsed.goal } : {}),
            ...(typeof parsed.next === 'string' && parsed.next ? { next: parsed.next } : {}),
            ...(Number.isFinite(parsed.endedAt) ? { endedAt: Number(parsed.endedAt) } : {}),
          };
        }
      } catch (error) {
        // 坏文件挪开，别让下一轮又读到它
        const backup = `${file}.corrupt-${Date.now()}`;
        try {
          await copyFile(file, backup);
          await rename(backup, `${backup}.bin`);
        } catch {
          /* 备份失败就算了 */
        }
        log.error?.(`续玩进度文件损坏，原文件已备份，当作没在玩：${error instanceof Error ? error.message : String(error)}`);
      }

      return cache;
    },

    get() {
      return cache;
    },

    /**
 * 记一轮（每轮结束调；event 是她做的有意义的事，可空）
     * @param {string} what
     * @param {number} round
     * @param {string} lastStep
     * @param {string} [event]
     */
    noteRound(what, round, lastStep, event) {
      /** @type {string[]} */
      const events = [...((cache && cache.events) ?? [])];
      let changed = !cache || cache.what !== what || cache.lastStep !== lastStep;

      if (event && !events.includes(event)) {
        events.push(event);
        if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
        // 有意义的事同步写进经历层，她以后能想起自己玩过什么。
        // 下游还没起来（取不到 / 返回 false）就先攒着，等能送了再补。
        pendingEvents.push(event);
        flushEvents();
        changed = true;
      }

      cache = {
        ...(cache ?? {}),
        what,
        round,
        lastStep,
        events,
        updatedAt: Date.now(),
      };

      if (changed) void persist();
      return cache;
    },

    /**
     * 收工：保留记录、写上「下次想干嘛」与收工时间。
     * `next` 为空时保留旧的——这次没说，上次说的还算数。
     * @param {string} [next]
     */
    finish(next) {
      if (!cache) return null; // 没在玩就不凭空造一条
      const trimmed = String(next ?? '').trim().slice(0, 200);
      const now = Date.now();
      cache = {
        ...cache,
        ...(trimmed ? { next: trimmed } : {}),
        endedAt: now,
        updatedAt: now,
      };
      void persist();
      return cache;
    },

    /** 异常中断 / 手动重置用；收工流程不调这个 */
    clear() {
      cache = null;
      void persist();
    },

    /** 注入用：上次玩到哪（没有则空串） */
    render() {
      if (!cache) return '';
      // 20261103 改：念出「在玩什么」与「上次是什么时候」——只报轮次她根本不知道自己玩的啥
      const parts = [
        cache.what
          ? `上次我在自己的时间里玩的是${cache.what}（第 ${cache.round} 轮）`
          : `上次我在自己的时间里玩过（第 ${cache.round} 轮）`,
      ];
      if (cache.endedAt) {
        const when = relativeDay(cache.endedAt);
        if (when) parts.push(`收工是${when}`);
      }
      if (cache.lastStep) parts.push(`最近一步是${cache.lastStep}`);
      if (cache.events.length) parts.push(`中间发生：${cache.events.join('；')}`);
      if (cache.next) {
        parts.push(cache.endedAt ? `上次玩完我说下次想${cache.next}` : `我这次说等会儿想${cache.next}`);
      }
      return `${parts.join('，')}。`;
    },
  };
}

export { MAX_EVENTS };