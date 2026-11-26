// @ts-check
/**
 * 「我今天真发出去过什么」台账（照旧栈 `src/phone/sent.ts` 等价搬迁）。
 *
 * 只做一件事：发送 / 发布 / 提交这类 risk=true 的动作成功时，
 * 把「要发的那段原文」记下来，跨轮、跨重启都能查回。
 *
 * 约束：
 *   - 原文只落本地 `<dataRoot>/phone/sent-YYYYMMDD.jsonl`，不进 prompt、不进长期记忆；
 *   - 只有她主动问（phone_sent_log）或玩耍收尾时才被读；
 *   - 普通浏览 / 点赞不记。
 */
import { appendFile, mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { dayKey, formatClock } from './util.js';

const PENDING_TTL_MS = 10 * 60 * 1000;
const DEFAULT_LIMIT = 8;
const MAX_DAYS = 3;
const MAX_PENDING_CHARS = 1_000;

const PLATFORM_LABEL = {
  'tv.danmaku.bili': 'b 站',
  'com.max.xiaoheihe': '小黑盒',
};

/**
 * 包名 → 给她看的平台名
 * @param {string} packageName
 * @returns {string}
 */
export function platformLabel(packageName) {
  const key = packageName.trim().toLowerCase();
  return PLATFORM_LABEL[key] ?? (key || '手机');
}

/**
 * 建一个「发送台账」实例
 * @param {{dir:string, keepDays:number}} options
 */
export function createSentLog(options) {
  /** @type {Map<string, {text:string, at:number}>} 刚输入过的原文 */
  const pending = new Map();

  const sentFile = (day) => join(options.dir, `sent-${day}.jsonl`);

  /**
   * input 成功后暂存原文（同一次发送前可以输入好几段，累积起来）
   * @param {string} sessionId
   * @param {string} text
   * @param {number} [at]
   */
  function rememberPending(sessionId, text, at = Date.now()) {
    const value = text.trim();
    if (!value) return;

    const prev = pending.get(sessionId);
    const merged = prev && at - prev.at <= PENDING_TTL_MS ? `${prev.text}\n${value}` : value;

    pending.set(sessionId, { text: merged.slice(-MAX_PENDING_CHARS), at });
  }

  /**
   * 发送成功后取走原文（只算一次）
   * @param {string} sessionId
   * @param {number} [at]
   * @returns {string}
   */
  function takePending(sessionId, at = Date.now()) {
    const item = pending.get(sessionId);
    pending.delete(sessionId);
    if (!item) return '';
    if (at - item.at > PENDING_TTL_MS) return '';
    return item.text;
  }

  /**
   * 输入被清空 / 换成别的目标：丢掉暂存
   * @param {string} sessionId
   */
  function clearPending(sessionId) {
    pending.delete(sessionId);
  }

  async function pruneOldFiles(today) {
    const keepDays = options.keepDays;
    if (keepDays <= 0) return;

    const threshold = dayKey(Date.now() - keepDays * 24 * 60 * 60 * 1_000);
    try {
      const files = await readdir(options.dir);
      await Promise.all(
        files
          .filter((name) => /^sent-\d{8}\.jsonl$/.test(name))
          .filter((name) => {
            const day = name.slice('sent-'.length, 'sent-'.length + 8);
            return day < threshold && day !== today;
          })
          .map((name) => unlink(join(options.dir, name)).catch(() => undefined)),
      );
    } catch {
      // 目录还不存在
    }
  }

  /**
   * 记一笔（失败静默）
   * @param {{platform:string, action:string, text:string, target:string, at?:number}} entry
   */
  async function record(entry) {
    const at = entry.at ?? Date.now();
    const line = JSON.stringify({
      at,
      platform: entry.platform,
      action: entry.action,
      text: entry.text.slice(0, MAX_PENDING_CHARS),
      target: entry.target.slice(0, 120),
    });

    try {
      const file = sentFile(dayKey(at));
      await mkdir(options.dir, { recursive: true });
      await appendFile(file, `${line}\n`, 'utf8');
      await pruneOldFiles(dayKey(at));
    } catch {
      // 记不住不影响这一次玩手机
    }
  }

  /**
   * @param {string} day
   * @returns {Promise<Array<{at:number,platform:string,action:string,text:string,target:string}>>}
   */
  async function readDay(day) {
    try {
      const raw = await readFile(sentFile(day), 'utf8');
      /** @type {Array<{at:number,platform:string,action:string,text:string,target:string}>} */
      const rows = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = /** @type {any} */ (JSON.parse(line));
          if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) continue;
          rows.push({
            at: parsed.at,
            platform: String(parsed.platform ?? ''),
            action: String(parsed.action ?? ''),
            text: String(parsed.text ?? ''),
            target: String(parsed.target ?? ''),
          });
        } catch {
          // 半行 / 坏行：跳过
        }
      }
      return rows;
    } catch {
      return [];
    }
  }

  /**
   * 最近发出去过什么（时间倒序）
   * @param {{limit?:number, since?:number, withinMs?:number, at?:number}} [opts]
   */
  async function recent(opts = {}) {
    const at = opts.at ?? Date.now();
    const since =
      opts.since ?? (opts.withinMs && opts.withinMs > 0 ? at - opts.withinMs : 0);
    const limit = Math.min(Math.max(Math.round(opts.limit ?? DEFAULT_LIMIT), 1), 30);

    /** @type {string[]} */
    const days = [];
    const span = since > 0 ? Math.min(MAX_DAYS, Math.ceil((at - since) / 86_400_000) + 1) : 1;
    for (let index = 0; index < span; index += 1) {
      days.push(dayKey(at - index * 86_400_000));
    }

    /** @type {Array<{at:number,platform:string,action:string,text:string,target:string}>} */
    const rows = [];
    for (const day of days) rows.push(...(await readDay(day)));

    return rows
      .filter((row) => (since > 0 ? row.at >= since : true))
      .sort((a, b) => b.at - a.at)
      .slice(0, limit);
  }

  return {
    rememberPending,
    takePending,
    clearPending,
    record,
    recent,

    /**
     * 给她看的人话（没有就空数组）
     * @param {{limit?:number,since?:number,withinMs?:number}} [opts]
     * @returns {Promise<string[]>}
     */
    async lines(opts = {}) {
      const rows = await recent(opts);
      return rows.map((row) => {
        const clock = formatClock(new Date(row.at));
        const platform = row.platform || '手机';
        const where = row.target ? `（在「${row.target}」那页）` : '';
        const shown = row.text.length > 120 ? `${row.text.slice(0, 120)}…` : row.text;
        return row.text
          ? `- ${clock} · ${platform}${where} ·「${shown}」`
          : `- ${clock} · ${platform}${where} · 发送动作成功，但没读到要发的原文`;
      });
    },
  };
}

/**
 * 页面最长的那段文字：帖子标题 / 对方消息
 * @param {any} screen
 * @returns {string}
 */
export function pageTitle(screen) {
  if (!screen) return '';
  const texts = screen.elements
    .filter((/** @type {any} */ element) => !element.editable)
    .map((/** @type {any} */ element) => (element.text || element.desc || '').replace(/\s+/g, ' ').trim())
    .filter((/** @type {string} */ text) => text.length >= 6);

  if (texts.length === 0) return '';
  return texts.sort((a, b) => b.length - a.length)[0].slice(0, 120);
}