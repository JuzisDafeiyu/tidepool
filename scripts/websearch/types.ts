/**
 * 本机联网搜索服务 —— 契约类型
 *
 * 这些类型是「照客户端抄的」：`src/agent/tools.ts` 只读这几个字段，
 * 字段名对不上就等于整条能力不可用，所以不要在这里"优化命名"。
 */

/** 搜索结果里的一条 */
export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  /** 可选：留空则客户端用 snippet */
  summary?: string;
  date?: string | null;
  site_name?: string | null;
  /** 官方接口有、客户端不读；留 null 保持一致 */
  rerank_score?: number | null;
}

/** /v1/tools/search 响应 */
export interface SearchResponse {
  results: SearchResultItem[];
}

/** /v1/tools/fetch 响应 */
export interface FetchResponse {
  title: string;
  content: string;
}

/** 错误响应：客户端只认这个形状 */
export interface ErrorResponse {
  error: { message: string };
}

/** 引擎返回的东西：要么有结果，要么明确告诉调度层「我被拦了」 */
export interface EngineOutcome {
  results: SearchResultItem[];
  /** true = 被验证页 / 限流拦下（不等于「没搜到」） */
  blocked: boolean;
}

/** 引擎签名 */
export type EngineRunner = (query: string, count: number) => Promise<EngineOutcome>;
