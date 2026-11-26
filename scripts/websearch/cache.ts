/**
 * 极简 TTL 缓存
 *
 * 搜索与正文各用一份，存在的意义只有一个：别把同一个 query 反复打到搜索引擎，
 * 本机 IP 被限流了整条兜底能力就废了。不引第三方依赖。
 */

interface Entry<T> {
  value: T;
  expireAt: number;
}

export class TtlCache<T> {
  private readonly map = new Map<string, Entry<T>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs: number, maxEntries = 200) {
    this.ttlMs = Math.max(0, ttlMs);
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(key: string): T | null {
    if (this.ttlMs <= 0) return null;

    const found = this.map.get(key);
    if (!found) return null;
    if (found.expireAt <= Date.now()) {
      this.map.delete(key);
      return null;
    }
    return found.value;
  }

  set(key: string, value: T): void {
    if (this.ttlMs <= 0) return;

    // 惰性清理：写的时候就顺手把过期的丢掉，不必开定时器
    if (this.map.size >= this.maxEntries) {
      const now = Date.now();
      for (const [key0, entry] of this.map) {
        if (entry.expireAt <= now) this.map.delete(key0);
      }
      // 还是满就丢最早写进来的那个
      if (this.map.size >= this.maxEntries) {
        const oldest = this.map.keys().next().value;
        if (oldest !== undefined) this.map.delete(oldest);
      }
    }

    this.map.set(key, { value, expireAt: Date.now() + this.ttlMs });
  }
}
