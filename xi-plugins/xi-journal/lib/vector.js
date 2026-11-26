// @ts-check
/**
 * 日记向量索引（等价搬自旧栈 `src/journal/vector.ts`，20261106 补迁）
 *
 * 为什么要有：日记里写的是**她自己的话**——「把箱子一趟趟搬上楼，累死」。
 * 而 `diary_search` 只做子串匹配：用「搬家」永远搜不到那一页。这一层补的是同义召回。
 *
 * 三条约束与旧栈同款：
 *   1. **整体重建**：日记量小（一天 0~3 条），每次给全量，不做增量 diff；
 *   2. **失败静默**：嵌入服务没起时 `refresh()` 返回 false，关键词检索照常；
 *   3. **只做补**：`diary_search` 先走关键词，命中不够才补向量——关键词命中的更准。
 *
 * 与旧栈的差别只有一处：旧栈依赖 `VectorIndex` 类，新栈 `xi-core/lib/embed.js` 只给了
 * `embedTexts` / `cosine`，所以这里自己存一个内存表（规模小，够用）。
 */
import { cosine, embedTexts, MEMORY_EMBED_MODEL } from '../../xi-core/lib/embed.js';

/** 索引里的条目 id：`时间#序号`。
 *  不能只用时间：它精确到秒，连着写两页会撞同一个值，后一页盖掉前一页。 */
function journalId(entry, index) {
  return `${String(entry?.time ?? '')}#${index}`;
}

/**
 * @param {{ store: any, logger?: any, everyMs?: number, model?: string, embed?: Function }} options
 */
export function createJournalVector(options) {
  const logger = options.logger ?? {};
  const everyMs = Number(options.everyMs ?? 10 * 60_000);
  const model = options.model ?? MEMORY_EMBED_MODEL;
  const embed = options.embed ?? ((texts) => embedTexts(texts, { model }));

  /** id -> { entry, vec } */
  let index = new Map();
  let ready = false;
  let timer = null;
  let running = false;

  /** 把整本日记重新嵌入一遍；失败就静默（关键词照常） */
  async function refresh() {
    if (running) return ready;
    running = true;
    try {
      const entries = (await options.store?.all?.()) ?? [];
      if (!Array.isArray(entries) || entries.length === 0) {
        index = new Map();
        ready = false;
        return false;
      }

      /** @type {string[]} */
      const texts = entries.map((entry) => String(entry?.text ?? '').trim());
      // 空页跳过（不占索引，也不浪费一次嵌入）
      const usable = texts.map((text, i) => ({ text, i })).filter((item) => item.text);
      if (usable.length === 0) {
        index = new Map();
        ready = false;
        return false;
      }

      const batchSize = 16;
      const vectors = [];
      for (let i = 0; i < usable.length; i += batchSize) {
        const batch = usable.slice(i, i + batchSize).map((item) => item.text);
        const out = await embed(batch);
        if (!Array.isArray(out) || out.length !== batch.length) throw new Error('embed 数量不匹配');
        vectors.push(...out);
      }

      const next = new Map();
      usable.forEach((item, k) => {
        next.set(journalId(entries[item.i], item.i), { entry: entries[item.i], vec: vectors[k] });
      });
      index = next;
      ready = true;
      logger.debug?.(`日记向量索引已重建：${next.size} 页`);
      return true;
    } catch (error) {
      // 嵌入服务没起 / 模型没拉：不算错，关键词那条路照走
      ready = false;
      logger.debug?.(`日记向量索引没建成（关键词照常）：${String(error)}`);
      return false;
    } finally {
      running = false;
    }
  }

  /** 语义检索；没索引 / 没 query 就返回空（调用方自己决定要不要说） */
  async function search(query, limit = 5) {
    const text = String(query ?? '').trim();
    if (!text || !ready || index.size === 0) return [];
    try {
      const [vec] = await embed([text]);
      if (!vec) return [];
      const scored = [...index.values()].map((item) => ({ entry: item.entry, score: cosine(vec, item.vec) }));
      scored.sort((a, b) => b.score - a.score);
      // 相似度太低的不算命中：宁可少给，也别把毫不相干的页翻出来
      return scored.filter((hit) => hit.score >= 0.5).slice(0, Math.max(1, limit));
    } catch (error) {
      logger.debug?.(`日记语义检索没成（关键词照常）：${String(error)}`);
      return [];
    }
  }

  function start() {
    void refresh();
    if (everyMs > 0) {
      timer = setInterval(() => void refresh(), everyMs);
      timer.unref?.();
    }
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    refresh,
    search,
    get ready() {
      return ready;
    },
    get size() {
      return index.size;
    },
  };
}