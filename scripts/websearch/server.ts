/**
 * 本机联网搜索服务
 *
 *   POST /v1/tools/search  {"query":"…","count":5,"need_content":false}
 *   POST /v1/tools/fetch   {"url":"https://…"}
 *   GET  /healthz          {"ok":true,"engines":[…],"uptime":秒}
 *
 * 为什么接口要与 DeepSeek 官方同形：机器人那边只要把 `WEB_TOOLS_BASE_URL`
 * 指到 `http://127.0.0.1:38090/v1`，`src/` 一行代码都不用改。
 *
 * 独立进程，不进 `dist/`、不进 pm2：它挂了只影响联网兜底层，不该牵动机器人重启。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { loadConfig } from './config.js';
import { TtlCache } from './cache.js';
import { FetchError, fetchPage } from './fetch-page.js';
import { SearchService } from './search.js';
import type { ErrorResponse, SearchResponse } from './types.js';

const config = loadConfig();
const startedAt = Date.now();

const log = (message: string): void => {
  const stamp = new Date().toISOString().slice(11, 19);
  console.log(`${stamp} ${message}`);
};

const searchService = new SearchService(config, log);
const searchCache = new TtlCache<SearchResponse>(config.searchCacheTtlMs);
const fetchCache = new TtlCache<{ title: string; content: string }>(config.fetchCacheTtlMs);

/** 请求体上限：搜索 / 抓取都只需要很小的 JSON */
const MAX_REQUEST_BYTES = 1_000_000;

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(raw.byteLength),
  });
  response.end(raw);
}

function sendError(response: ServerResponse, status: number, message: string): void {
  const payload: ErrorResponse = { error: { message } };
  sendJson(response, status, payload);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.byteLength;
    if (size > MAX_REQUEST_BYTES) throw new Error('请求体太大');
    chunks.push(buffer);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

/** 鉴权：默认宽松（只要有非空 Bearer），严格模式比对 token */
function authorized(request: IncomingMessage): boolean {
  const header = request.headers.authorization ?? '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) return false;
  if (!config.requireToken) return true;
  return token === config.token;
}

async function handleSearch(request: IncomingMessage, response: ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = await readJson(request);
  } catch {
    sendError(response, 400, '请求体不是合法 JSON');
    return;
  }

  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) {
    sendError(response, 400, 'query 不能为空');
    return;
  }
  if (query.length > 128) {
    sendError(response, 400, 'query 太长了（最多 128 字）');
    return;
  }

  // count 由服务端夹到 1~10：不依赖引擎是否听话
  const rawCount = typeof body.count === 'number' ? body.count : 5;
  const count = Math.min(10, Math.max(1, Math.round(rawCount)));

  const cacheKey = `${count}|${query}`;
  const cached = searchCache.get(cacheKey);
  if (cached) {
    log(`[search] cache hit: ${query}`);
    sendJson(response, 200, cached);
    return;
  }

  let results;
  try {
    results = await searchService.search(query, count);
  } catch (error) {
    sendError(response, 503, error instanceof Error ? error.message : '搜索暂时不可用');
    return;
  }

  if (results === null) {
    sendError(response, 503, '搜索服务暂时不可用（引擎全部被限流或被拦）');
    return;
  }

  const payload: SearchResponse = { results };
  searchCache.set(cacheKey, payload);
  sendJson(response, 200, payload);
}

async function handleFetch(request: IncomingMessage, response: ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = await readJson(request);
  } catch {
    sendError(response, 400, '请求体不是合法 JSON');
    return;
  }

  const url = typeof body.url === 'string' ? body.url.trim() : '';
  if (!url) {
    sendError(response, 400, 'url 不能为空');
    return;
  }

  const cached = fetchCache.get(url);
  if (cached) {
    log(`[fetch] cache hit: ${url}`);
    sendJson(response, 200, cached);
    return;
  }

  try {
    const page = await fetchPage(url, {
      timeoutMs: config.timeoutMs,
      maxBytes: config.maxBodyBytes,
      maxChars: config.maxContentChars,
    });
    fetchCache.set(url, page);
    sendJson(response, 200, page);
  } catch (error) {
    if (error instanceof FetchError) {
      sendError(response, error.status, error.message);
      return;
    }
    sendError(
      response,
      502,
      `抓取失败：${error instanceof Error ? error.message.slice(0, 100) : String(error)}`,
    );
  }
}

const server = createServer((request, response) => {
  const path = (request.url ?? '/').split('?')[0] ?? '/';

  if (request.method === 'GET' && (path === '/healthz' || path === '/health')) {
    sendJson(response, 200, {
      ok: true,
      engines: searchService.engines,
      uptime: Math.round((Date.now() - startedAt) / 1000),
    });
    return;
  }

  if (request.method !== 'POST' || !path.startsWith('/v1/tools/')) {
    sendError(response, 404, '没有这个接口');
    return;
  }

  if (!authorized(request)) {
    sendError(response, 401, '缺少 Authorization: Bearer <token>');
    return;
  }

  const handler =
    path === '/v1/tools/search'
      ? handleSearch
      : path === '/v1/tools/fetch'
        ? handleFetch
        : null;

  if (!handler) {
    sendError(response, 404, '没有这个接口');
    return;
  }

  void handler(request, response).catch((error) => {
    log(`[server] 未处理异常：${error instanceof Error ? error.message : String(error)}`);
    if (!response.headersSent) sendError(response, 500, '服务内部出错了');
  });
});

server.listen(config.port, config.host, () => {
  log(
    `[websearch] 监听 http://${config.host}:${config.port}  ` +
      `引擎=${searchService.engines.join(' > ') || '（未识别，检查 WEBSEARCH_ENGINES）'}  ` +
      `鉴权=${config.requireToken ? '严格' : '宽松'}`,
  );
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log(`[websearch] 收到 ${signal}，退出`);
    server.close(() => process.exit(0));
  });
}
