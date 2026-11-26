// @ts-check
/**
 * 极简 TTL 缓存（等价搬自 `scripts/websearch/cache.ts`）
 *
 * 搜索与正文各用一份，存在的意义只有一个：别把同一个 query 反复打到搜索引擎，
 * 本机 IP 被限流了整条兜底能力就废了。不引第三方依赖。
 */

/**
 * @template T
 * @param {number} ttlMs
 * @param {number} [maxEntries]
 */
export function createTtlCache(ttlMs, maxEntries = 200) {
  const ttl = Math.max(0, ttlMs);
  const max = Math.max(1, maxEntries);
  /** @type {Map<string, {value: T, expireAt: number}>} */
  const map = new Map();

  return {
    /** @param {string} key @returns {T|null} */
    get(key) {
      if (ttl <= 0) return null;
      const found = map.get(key);
      if (!found) return null;
      if (found.expireAt <= Date.now()) {
        map.delete(key);
        return null;
      }
      return found.value;
    },
    /** @param {string} key @param {T} value */
    set(key, value) {
      if (ttl <= 0) return;
      // 惰性清理：写的时候就顺手把过期的丢掉，不必开定时器
      if (map.size >= max) {
        const now = Date.now();
        for (const [key0, entry] of map) {
          if (entry.expireAt <= now) map.delete(key0);
        }
        if (map.size >= max) {
          const oldest = map.keys().next().value;
          if (oldest !== undefined) map.delete(oldest);
        }
      }
      map.set(key, { value, expireAt: Date.now() + ttl });
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}