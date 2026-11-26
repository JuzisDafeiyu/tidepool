// @ts-check
/**
 * 永久「看过」清单 —— 照旧栈 `src/video/watched.ts` 等价搬迁（D10）。
 *
 * 为什么单独一份：任务记录只留最近若干条、还会按天清理；但「这条我看过了」
 * 要长期有效，所以单独存 `data/video/watched.json`，不参与缓存清理。
 *
 * 去重键：能抠出 BV 号就用 BV 号（`b23.tv` 短链与全链能对上同一条），否则用完整链接/路径。
 *
 * 20261106（Y3 补）：条目里多挂一份 `summary`（讲了什么 / 关键点 / 一句话 / topics），
 * 给 `video_summary` 用。旧栈那是单独一个 `VideoStore` 存 `task.summary`，可按任务 id 取；
 * 新栈没有任务库，摘要跟着「看过清单」走更省事，也正好用得上它天然的「最近一条」排序。
 * 语义等价：不传 id 就取最近看完的一条，传了按 BV 号 / 链接 / 标题找。
 */
import { statSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * @typedef {{digest:string, keyPoints:string[], recommend?:string, topics:string[], at:string}} WatchedSummary
 * @typedef {{key:string, link:string, title:string, at:string, summary?:WatchedSummary}} WatchedEntry
 */

/**
 * 摘要归一：坏字段一律降成安全的空值，别让一条脏记录把整份清单读崩。
 * @param {unknown} raw
 * @returns {WatchedSummary}
 */
function normalizeSummary(raw) {
  const s = /** @type {any} */ (raw);
  return {
    digest: String(s.digest ?? ''),
    keyPoints: Array.isArray(s.keyPoints) ? s.keyPoints.map(String).slice(0, 8) : [],
    ...(s.recommend ? { recommend: String(s.recommend) } : {}),
    topics: Array.isArray(s.topics) ? s.topics.map(String).slice(0, 12) : [],
    at: String(s.at ?? ''),
  };
}

/**
 * 看着像本地路径（不是 http(s) 链接）。
 * @param {string} text
 * @returns {boolean}
 */
function looksLocalPath(text) {
  if (!text) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return false; // http(s)、file:// 之类当链接
  return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\') || text.startsWith('/');
}

/**
 * 本地文件的指纹（大小 + mtime）。同名不同片会被识别成另一条。
 * 拿不到（文件被删/无权限）返回 null —— 那就退回只用路径。
 * @param {string} file
 * @returns {string|null}
 */
export function localFingerprint(file) {
  try {
    const st = statSync(file);
    if (!st.isFile()) return null;
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

/**
 * 去重键：BV 号优先（小写）；本地文件带上 `大小:mtime` 指纹；其余用整条链接。
 *
 * @param {string} link
 * @param {string|null} [fingerprint] 显式给指纹（不给就自己 stat）；传 null = 强制不用指纹
 * @returns {string}
 */
export function watchedKeyOf(link, fingerprint) {
  const text = String(link ?? '').trim();
  const matched = /BV[0-9A-Za-z]{10}/.exec(text);
  if (matched) return matched[0].toLowerCase();

  const fp = fingerprint === undefined ? (looksLocalPath(text) ? localFingerprint(text) : null) : fingerprint;
  return fp ? `${text}|${fp}` : text;
}

/**
 * @param {{file: string, logger?: {info?:Function, warn?:Function, debug?:Function}}} options
 */
export function createWatched(options) {
  const file = options.file;
  const logger = options.logger ?? {};
  /** @type {Map<string, WatchedEntry>} */
  const entries = new Map();

  /** 读回清单；坏文件从空开始（不能让一条坏记录挡住看视频） */
  async function init() {
    try {
      const raw = await readFile(file, 'utf8');
      /** @type {unknown} */
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const entry = /** @type {any} */ (item);
          if (!entry?.key) continue;
          entries.set(String(entry.key), {
            key: String(entry.key),
            link: String(entry.link ?? ''),
            title: String(entry.title ?? ''),
            at: String(entry.at ?? ''),
            ...(entry.summary && typeof entry.summary === 'object'
              ? { summary: normalizeSummary(entry.summary) }
              : {}),
          });
        }
      }
    } catch {
      /* 第一次跑没有文件；损坏也当没有 */
    }
    if (entries.size > 0) logger.debug?.(`看过清单：${entries.size} 条`);
  }

  /** 这条看过没有 */
  function find(link) {
    return entries.get(watchedKeyOf(link)) ?? null;
  }

  /** 记一笔「看过了」；同一条再记会更新时间与标题（已经存下的摘要留着） */
  async function add(link, title = '') {
    const key = watchedKeyOf(link);
    if (!key) return;
    const prev = entries.get(key);
    entries.set(key, {
      key,
      link: String(link ?? '').trim(),
      title: String(title ?? '').trim().slice(0, 120),
      at: new Date().toISOString(),
      ...(prev?.summary ? { summary: prev.summary } : {}),
    });
    await flush();
  }

  /**
   * 把这次看出来的摘要挂到「看过」条目上；条目还没建就顺手建一条。
   * @param {string} link
   * @param {{digest?:string, keyPoints?:string[], recommend?:string, topics?:string[]}} [summary]
   * @returns {Promise<boolean>}
   */
  async function saveSummary(link, summary = {}) {
    const key = watchedKeyOf(link);
    if (!key) return false;
    const prev = entries.get(key) ?? {
      key,
      link: String(link ?? '').trim(),
      title: '',
      at: new Date().toISOString(),
    };
    entries.set(key, {
      ...prev,
      summary: normalizeSummary({ ...summary, at: new Date().toISOString() }),
    });
    await flush();
    return true;
  }

  /**
   * 找一条摘要。
   * 给了 id（BV 号 / 链接 / 标题里的一段字）就按它找，找不到返回 null；
   * 不给就取**最近一条带摘要的**（旧栈 `service.summary(videoId?)` 同语义）。
   *
   * @param {string} [id]
   * @returns {WatchedEntry|null}
   */
  function findSummary(id) {
    const text = String(id ?? '').trim();

    if (text) {
      const direct = entries.get(text) ?? entries.get(watchedKeyOf(text));
      if (direct?.summary) return direct;

      const lower = text.toLowerCase();
      for (const entry of entries.values()) {
        if (!entry.summary) continue;
        if (entry.link === text || entry.title === text) return entry;
      }
      for (const entry of entries.values()) {
        if (!entry.summary) continue;
        if (entry.title && entry.title.toLowerCase().includes(lower)) return entry;
        if (entry.link && entry.link.toLowerCase().includes(lower)) return entry;
      }
      return null;
    }

    const withSummary = [...entries.values()].filter((entry) => entry.summary);
    if (withSummary.length === 0) return null;
    return withSummary.sort((a, b) =>
      String(b.summary?.at || b.at).localeCompare(String(a.summary?.at || a.at)),
    )[0];
  }

  /** 临时文件 + rename：断电不留半个文件 */
  async function flush() {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(tmp, JSON.stringify([...entries.values()], null, 2), 'utf8');
      await rename(tmp, file);
    } catch (error) {
      logger.warn?.(`看过清单落盘失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    init,
    find,
    add,
    saveSummary,
    findSummary,
    keyOf: watchedKeyOf,
    get count() {
      return entries.size;
    },
  };
}