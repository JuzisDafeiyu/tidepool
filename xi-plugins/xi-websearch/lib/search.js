// @ts-check
/**
 * 引擎调度（等价搬自 `scripts/websearch/search.ts`）
 *
 * 顺序尝试，第一个拿到 ≥1 条就返回；单个引擎被拦就换下一个。
 * 三条不许打折的规矩：
 *   1. 被拦 ≠ 没搜到：全挂要抛「都被拦了」，只有「引擎正常返回 0 条」才给空数组；
 *   2. 全局并发 1（串行队列），同引擎有最小请求间隔，别把本机 IP 送进黑名单；
 *   3. 结果按 URL 归一化去重、摘要截到 300 字。
 */
import { baidu } from './engines/baidu.js';
import { bingHtml } from './engines/bing-html.js';
import { bingRss } from './engines/bing-rss.js';
import { ddgLite } from './engines/ddg-lite.js';

/** @typedef {{results: any[], blocked: boolean}} EngineOutcome */
/** @typedef {(query:string, count:number, options:{timeoutMs:number, maxBytes:number, requestTextImpl?:any}) => Promise<EngineOutcome>} Engine */

/** 引擎表：名字 → 实现 */
export const ENGINES = {
  bing_rss: bingRss,
  bing_html: bingHtml,
  ddg_lite: ddgLite,
  baidu,
};

/** 队列上限：排太多说明上游已经堵了，直接承认比慢慢排队诚实 */
const QUEUE_LIMIT = 8;
/** 被拦之后该引擎冷却多久 */
const COOLDOWN_MS = 5 * 60_000;

export class SearchService {
  /**
   * @param {{ engines: string[], timeoutMs: number, minIntervalMs: number, maxBodyBytes: number }} config
   * @param {(message: string) => void} onLog
   */
  constructor(config, onLog) {
    this.config = config;
    this.onLog = onLog;
    /** @type {Map<string, number>} 每个引擎下一次最早可请求时间 */
    this.nextAt = new Map();
    /** 串行队列长度 */
    this.queued = 0;
  }

  /** 引擎清单（健康检查用） */
  get engines() {
    return this.config.engines.filter((name) => ENGINES[name] !== undefined);
  }

  /**
   * 搜一次
   *
   * 返回 null 表示「全部引擎被拦 / 不可用」→ 调用方说「这会儿搜不了」；
   * 返回空数组表示「引擎正常但确实没结果」。
   *
   * @param {string} query
   * @param {number} count
   * @param {{ requestTextImpl?: any }} [options]
   * @returns {Promise<any[]|null>}
   */
  async search(query, count, options = {}) {
    if (this.queued >= QUEUE_LIMIT) throw new Error('搜索请求排太多了，等会儿再试');

    this.queued += 1;
    try {
      let sawUsable = false;

      for (const name of this.engines) {
        const runner = ENGINES[name];
        if (!runner) continue;

        const wait = (this.nextAt.get(name) ?? 0) - Date.now();
        if (wait > 0) {
          // 冷却中：跳过，别让一个被限流的引擎拖住整轮
          this.onLog(`[search] ${name} 冷却中，跳过`);
          continue;
        }

        this.nextAt.set(name, Date.now() + this.config.minIntervalMs);

        try {
          const outcome = await runner(query, count, {
            timeoutMs: this.config.timeoutMs,
            maxBytes: Math.min(this.config.maxBodyBytes, 3 * 1024 * 1024),
            requestTextImpl: options.requestTextImpl,
          });

          if (outcome.blocked) {
            this.onLog(`[search] ${name} 被拦 / 限流，换下一个引擎`);
            this.nextAt.set(name, Date.now() + COOLDOWN_MS);
            continue;
          }

          sawUsable = true;
          if (outcome.results.length > 0) {
            return dedupe(outcome.results).slice(0, count);
          }
        } catch (error) {
          this.onLog(`[search] ${name} 出错：${error instanceof Error ? error.message : String(error)}`);
          this.nextAt.set(name, Date.now() + COOLDOWN_MS);
        }
      }

      // 有引擎正常应答但没有结果 → 真空结果；一个都没正常应答 → 视为全部被拦
      return sawUsable ? [] : null;
    } finally {
      this.queued -= 1;
    }
  }
}

/** 读一下引擎表里有没有这个名字（配置写错时给个清楚提示） */
export function isKnownEngine(name) {
  return ENGINES[String(name)] !== undefined;
}

/** 按 URL 归一化去重：去 utm_* / spm 参数、去末尾斜杠、host 小写 */
export function dedupe(results) {
  const seen = new Set();
  const kept = [];

  for (const item of results) {
    const key = normalizeUrl(item.url);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(item);
  }

  return kept;
}

export function normalizeUrl(raw) {
  try {
    const url = new URL(raw);
    url.hostname = url.hostname.toLowerCase();
    for (const name of [...url.searchParams.keys()]) {
      if (/^utm_/i.test(name) || name.toLowerCase() === 'spm') url.searchParams.delete(name);
    }
    url.hash = '';
    const text = url.toString();
    return text.endsWith('/') ? text.slice(0, -1) : text;
  } catch {
    return String(raw ?? '');
  }
}