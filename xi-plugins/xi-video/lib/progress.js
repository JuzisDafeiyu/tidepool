// @ts-check
/**
 * 追更进度（旧栈 `src/video/progress.ts` 等价搬迁）。
 *
 * 「看到第几集 + 这集讲了什么 + 有谁」落盘，下次接着看能想起剧情。
 * 和 `watched.js`（看过没）**不是一回事**：那个管「这条视频要不要再看」，
 * 这个管「这部剧追到哪、上次讲到哪」，治的是「下次看这谁啊」。
 *
 * 只存摘要、不存原文；同剧覆盖（按剧名小写归一），最多记 20 部。
 */
import fs from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 最多记几部在追的剧（这份是「在追清单」，太长会注不下） */
export const MAX_PROGRESS_ENTRIES = 20;

/**
 * @typedef {{title:string, episode:number, plot:string, characters?:string, updatedAt:number}} ProgressEntry
 */

/** 剧名归一：去空白 + 小写 */
function norm(title) {
  return String(title ?? '').trim().toLowerCase();
}

/** 截断（带省略号） */
function clip(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * 相对时间：今天 / 昨天 / N 天前（「什么时候看的」）
 *
 * 20261103 补：旧栈只存 `updatedAt` 不念出来，她分不清「昨天刚看」和「两个月前看过」。
 */
export function watchedWhen(at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= 0) return '';
  const startOf = (/** @type {number} */ ts) => {
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const days = Math.round((startOf(now) - startOf(at)) / 86_400_000);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.round(days / 30)} 个月前`;
  return `${Math.round(days / 365)} 年前`;
}

/**
 * @param {{file: string, logger?: {info?:Function, warn?:Function, debug?:Function, error?:Function}}} options
 */
export function createProgress(options) {
  const file = options.file;
  const logger = options.logger ?? {};
  /** @type {Map<string, ProgressEntry>} */
  const entries = new Map();

  /** 读回清单；坏文件当「没在追」（旧栈会先备份，这里只记一条 warn） */
  async function init() {
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      return; // 第一次跑没有文件
    }
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        const entry = /** @type {any} */ (item);
        if (!entry?.title) continue;
        entries.set(norm(entry.title), {
          title: String(entry.title),
          episode: Math.max(1, Math.round(Number(entry.episode) || 1)),
          plot: String(entry.plot ?? ''),
          characters: entry.characters ? String(entry.characters) : undefined,
          updatedAt: Number(entry.updatedAt) || 0,
        });
      }
    } catch (error) {
      logger.warn?.(`追更进度文件读不了，当作没在追：${error instanceof Error ? error.message : String(error)}`);
    }
    if (entries.size > 0) logger.debug?.(`追更进度：${entries.size} 部`);
  }

  /** 记一笔：看完了第几集，剧情是…（同剧覆盖；超 20 部挤掉最老的） */
  async function upsert(title, episode, plot, characters = '') {
    const key = norm(title);
    if (!key) return;
    entries.set(key, {
      title: String(title).trim().slice(0, 60),
      episode: Math.max(1, Math.round(Number(episode) || 1)),
      plot: String(plot ?? '').trim().slice(0, 200),
      characters: String(characters ?? '').trim().slice(0, 120) || undefined,
      updatedAt: Date.now(),
    });

    if (entries.size > MAX_PROGRESS_ENTRIES) {
      const oldest = [...entries.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
      if (oldest) entries.delete(norm(oldest.title));
    }

    await flush();
  }

  /** 某一部追到哪了 */
  function get(title) {
    return entries.get(norm(title)) ?? null;
  }

  /** 按最近更新排序 */
  function list() {
    return [...entries.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 注入用：最近在追的（最多 max 部，一部一句话）；没有则空串 */
  function renderRecent(max = 2) {
    const recent = list().slice(0, max);
    if (recent.length === 0) return '';
    // 20261103 补：念出「什么时候看的」——只有集数没有时间，她分不清昨天还是上个月
    return `你在追的：${recent
      .map((item) => {
        const when = watchedWhen(item.updatedAt);
        return `《${item.title}》看到第 ${item.episode} 集（${when ? `${when}看的，` : ''}${clip(item.plot, 60)}）`;
      })
      .join('；')}。`;
  }

  /** 临时文件 + rename：断电不留半个文件 */
  async function flush() {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(tmp, JSON.stringify(list(), null, 2), 'utf8');
      await rename(tmp, file);
    } catch (error) {
      logger.warn?.(`追更进度落盘失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    init,
    upsert,
    get,
    list,
    renderRecent,
    get count() {
      return entries.size;
    },
  };
}