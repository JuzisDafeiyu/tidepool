/**
 * 本机联网搜索服务的配置
 *
 * 这是独立进程：配置只在这里集中读一次，不散落到各处，
 * 也不并进 `src/config.ts`（那是机器人主进程的管辖范围）。
 *
 * 所有默认值都必须「不配也能起」：起不来也只影响联网兜底层，不牵动机器人。
 *
 * 读 `.env`：本服务是独立进程，不经过 `src/config.ts`，所以要自己加载一次，
 * 让 `WEBSEARCH_*` 可以在仓库根的 `.env` 里统一改（而不是只能靠启动脚本 set）。
 */
import 'dotenv/config';

export interface WebSearchConfig {
  host: string;
  port: number;
  engines: string[];
  timeoutMs: number;
  minIntervalMs: number;
  searchCacheTtlMs: number;
  fetchCacheTtlMs: number;
  requireToken: boolean;
  token: string;
  maxBodyBytes: number;
  /** 给模型看的正文上限（客户端还会按 WEB_FETCH_MAX_CHARS 再截） */
  maxContentChars: number;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return !['0', 'false', 'no', 'off'].includes(raw);
}

/** 读配置；严格模式开了却没 token 时直接拒绝启动 */
export function loadConfig(): WebSearchConfig {
  const requireToken = envBool('WEBSEARCH_REQUIRE_TOKEN', false);
  const token = process.env.WEBSEARCH_TOKEN?.trim() ?? '';

  if (requireToken && !token) {
    throw new Error('WEBSEARCH_REQUIRE_TOKEN=true 但 WEBSEARCH_TOKEN 为空：要么补 token，要么关掉严格模式');
  }

  // bing_rss 排第一：结构化 XML、摘要完整、给的是真实 URL；
  // bing_html 类名会变、偶尔抽不到摘要。baidu 不放进默认链路（实测返回 baidu.com/link 跳转链 + 摘要为空）。
  const engines = (process.env.WEBSEARCH_ENGINES?.trim() || 'bing_rss,bing_html,ddg_lite')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  return {
    host: process.env.WEBSEARCH_HOST?.trim() || '127.0.0.1',
    port: envInt('WEBSEARCH_PORT', 38090),
    engines,
    // 必须小于客户端 20s：服务端要在客户端断线前给出结论
    timeoutMs: envInt('WEBSEARCH_TIMEOUT_MS', 8_000),
    minIntervalMs: envInt('WEBSEARCH_MIN_INTERVAL_MS', 1_000),
    searchCacheTtlMs: envInt('WEBSEARCH_CACHE_TTL_MS', 300_000),
    fetchCacheTtlMs: envInt('WEBSEARCH_FETCH_CACHE_TTL_MS', 1_800_000),
    requireToken,
    token,
    maxBodyBytes: envInt('WEBSEARCH_MAX_BODY_BYTES', 5 * 1024 * 1024),
    maxContentChars: envInt('WEBSEARCH_MAX_CONTENT_CHARS', 50_000),
  };
}
