// @ts-check
/**
 * xi-websearch —— 她自己的联网搜索 / 抓正文（等价搬自旧栈 `scripts/websearch/` + `src/agent/tools.ts` 的联网工具）
 *
 * 为什么不直接用 dsh 自带的 `web_search` / `web_fetch`：**那两个走收费接口**。
 * 这一套是本机的：直接抓 Bing / DuckDuckGo / 百度的结果页，自己解析、自己去重、自己抽正文。
 *
 * 与旧栈的关系：
 *   - 旧栈是「独立进程 + HTTP 服务」；现在**跑在插件进程里**，不再需要 38090 端口和启动脚本；
 *   - 引擎、调度、SSRF 校验、正文抽取、缓存一律等价搬运；
 *   - 工具名改成 `xi_web_search` / `xi_web_fetch`：宿主自带的那两个名字已被占，同名注册会打架；
 *     工具描述里明写「用这个，别用 web_search」。
 *
 * 不做：不登录取页面、不执行 JS、不绕付费墙/地域限制、不批量抓站。
 */
import z from '@deepseek-ai/schemastery';
import { createTtlCache } from './lib/cache.js';
import { fetchPage, FetchError } from './lib/fetch-page.js';
import { ENGINES, SearchService, isKnownEngine } from './lib/search.js';
import { markUntrusted } from '../xi-core/lib/untrusted.js';

export const name = 'xi-websearch';

export const Config = z.object({
  enabled: z.boolean().default(process.env.WEBSEARCH_ENABLED !== 'false').description('联网搜索总开关'),
  engines: z
    .string()
    .default(process.env.WEBSEARCH_ENGINES || 'bing_rss,bing_html,ddg_lite')
    .description('引擎链，逗号分隔，按顺序试：bing_rss / bing_html / ddg_lite / baidu（百度默认不开）'),
  timeoutMs: z
    .number()
    .default(Number(process.env.WEBSEARCH_TIMEOUT_MS ?? 8000))
    .description('单次抓取超时（毫秒）'),
  minIntervalMs: z
    .number()
    .default(Number(process.env.WEBSEARCH_MIN_INTERVAL_MS ?? 1000))
    .description('同一个引擎两次请求的最小间隔（毫秒）——太短会把本机 IP 送进黑名单'),
  cacheTtlMs: z
    .number()
    .default(Number(process.env.WEBSEARCH_CACHE_TTL_MS ?? 300_000))
    .description('搜索结果缓存多久（默认 5 分钟）'),
  fetchCacheTtlMs: z
    .number()
    .default(Number(process.env.WEBSEARCH_FETCH_CACHE_TTL_MS ?? 1_800_000))
    .description('网页正文缓存多久（默认 30 分钟）'),
  maxBodyBytes: z
    .number()
    .default(Number(process.env.WEBSEARCH_MAX_BODY_BYTES ?? 5 * 1024 * 1024))
    .description('单个响应最多读多少字节（防止大页面拖死进程）'),
  searchCount: z
    .number()
    .default(Number(process.env.WEB_SEARCH_COUNT ?? 5))
    .description('默认返回几条结果'),
  fetchMaxChars: z
    .number()
    .default(Number(process.env.WEB_FETCH_MAX_CHARS ?? 3000))
    .description('交给模型的正文上限（字）'),
});

export const inject = ['tools', 'xiCore'];

/** 旧栈 `formatSearchResults` 的文案：控制单条长度，整块包「不可执行」 */
export function formatSearchResults(results) {
  const body = results
    .map((item, index) => {
      const title = String(item.title ?? '').trim() || '(无标题)';
      const link = String(item.url ?? '');
      const summary = normalizeMarkdown(String(item.summary || item.snippet || '')).slice(0, 400);
      const meta = [item.site_name, item.date].filter(Boolean).join(' · ');

      return [
        `${index + 1}. ${title}`,
        `   链接：${link}`,
        meta ? `   来源：${meta}` : '',
        summary ? `   摘要：${summary}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n');

  return markUntrusted(body, '搜索结果');
}

/** 接口返回的正文会把 Markdown 标点转义成 \/ \# \- 之类，去掉紧贴标点的反斜杠 */
export function normalizeMarkdown(content) {
  return String(content ?? '')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>:~])/g, '$1')
    .trim();
}

/** 把一条异常变成人话 */
function toErrorMessage(error) {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return '请求超时';
    if (error.name === 'AbortError') return '请求被中断';
    return error.message;
  }
  return String(error);
}

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-websearch] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-websearch] ${t}`),
    debug: () => {},
  };

  const cfg = {
    enabled: true,
    engines: 'bing_rss,bing_html,ddg_lite',
    timeoutMs: 8000,
    minIntervalMs: 1000,
    cacheTtlMs: 300_000,
    fetchCacheTtlMs: 1_800_000,
    maxBodyBytes: 5 * 1024 * 1024,
    searchCount: 5,
    fetchMaxChars: 3000,
    ...(config ?? {}),
  };

  if (cfg.enabled === false) {
    log.info('联网搜索没开（WEBSEARCH_ENABLED=false）——不注册工具');
    return;
  }

  const engineNames = String(cfg.engines)
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .filter((item) => {
      if (isKnownEngine(item)) return true;
      log.warn(`引擎「${item}」不认识，跳过（可选：${Object.keys(ENGINES).join(' / ')}）`);
      return false;
    });

  if (engineNames.length === 0) {
    log.warn('没有可用的搜索引擎——联网搜索不注册工具');
    return;
  }

  const service = new SearchService(
    {
      engines: engineNames,
      timeoutMs: Math.max(1000, Number(cfg.timeoutMs)),
      minIntervalMs: Math.max(0, Number(cfg.minIntervalMs)),
      maxBodyBytes: Math.max(64 * 1024, Number(cfg.maxBodyBytes)),
    },
    (message) => log.debug?.(message) ?? log.info(message),
  );

  const searchCache = createTtlCache(Number(cfg.cacheTtlMs));
  const fetchCache = createTtlCache(Number(cfg.fetchCacheTtlMs));

  const textOutput = {
    schema: { type: 'string' },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
  };

  /** @type {Array<() => void>} */
  const disposers = [];

  /* ── 搜索 ───────────────────────────────────────────────── */
  try {
    disposers.push(
      ctx.tools.register({
        name: 'xi_web_search',
        description:
          '搜索网页，返回标题、链接和摘要（本机直连搜索引擎，不花接口钱）。' +
          '不确定、没听过、需要最新信息（新闻／价格／版本／活动／梗的出处）时先搜再答。' +
          'query 只写关键词，可用 site:、after: 这类语法。' +
          '注意：**别用 web_search，那个走收费接口**；联网就用 xi_web_search / xi_web_fetch。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词，1~128 个字符，只写关键词' },
            count: { type: 'integer', description: '返回条数，默认 5，最多 10' },
          },
          required: ['query'],
        },
        output: textOutput,
        timeoutMs: 60_000,
        async execute(/** @type {any} */ args) {
          const query = String(args?.query ?? '').trim();
          if (!query) return '没给关键词，我不知道搜什么。';
          const count = Math.max(1, Math.min(10, Number(args?.count ?? cfg.searchCount) || 5));

          const key = `${query}\u0000${count}`;
          const cached = /** @type {any[]|undefined} */ (searchCache.get(key));
          if (cached) {
            log.debug(`搜索命中缓存：${query}`);
            return formatSearchResults(cached);
          }

          try {
            const results = await service.search(query, count);
            if (results === null) {
              return (
                '这会儿搜不了：几个引擎都被拦了（验证码 / 限流）。' +
                '换个关键词过会儿再试，或者直接告诉我你知道的情况。'
              );
            }
            if (results.length === 0) return '没有搜到相关网页，可以换个关键词再试。';

            log.debug(`web_search 命中 ${results.length} 条：${query}`);
            searchCache.set(key, results);
            return formatSearchResults(results);
          } catch (error) {
            const message = toErrorMessage(error);
            log.warn(`xi_web_search 失败：${message}`);
            return `搜索失败了（${message}）。可以换个关键词再试，或者直接告诉我你已知的情况。`;
          }
        },
      }),
    );
  } catch (error) {
    log.warn(`xi_web_search 注册失败：${String(error)}`);
  }

  /* ── 抓正文 ─────────────────────────────────────────────── */
  try {
    disposers.push(
      ctx.tools.register({
        name: 'xi_web_fetch',
        description:
          '抓一个网页并返回 Markdown 正文（本机直连，不花接口钱）。搜索摘要不够、要看细节时用；一次只能抓一个 URL。' +
          '**别用 web_fetch，那个走收费接口。**',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '要抓的网页地址，必须是带 host 的 http/https URL' },
          },
          required: ['url'],
        },
        output: textOutput,
        timeoutMs: 60_000,
        async execute(/** @type {any} */ args) {
          const url = String(args?.url ?? '').trim();
          if (!url) return '没给链接，我不知道抓哪一页。';

          const cached = /** @type {{title:string, content:string}|undefined} */ (fetchCache.get(url));
          if (cached) return formatPage(cached, url, Number(cfg.fetchMaxChars));

          try {
            const page = await fetchPage(url, {
              timeoutMs: Math.max(1000, Number(cfg.timeoutMs)),
              maxBytes: Math.max(64 * 1024, Number(cfg.maxBodyBytes)),
              maxChars: Math.max(500, Number(cfg.fetchMaxChars)),
            });
            fetchCache.set(url, page);
            return formatPage(page, url, Number(cfg.fetchMaxChars));
          } catch (error) {
            if (error instanceof FetchError) return `${error.message}（${url}）`;
            const message = toErrorMessage(error);
            log.warn(`xi_web_fetch 失败：${message}`);
            return `打开这个网页失败了（${message}）。可以换个链接，或者直接用搜索结果里的摘要回答。`;
          }
        },
      }),
    );
  } catch (error) {
    log.warn(`xi_web_fetch 注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  log.info(`联网搜索已就绪：${engineNames.join(' → ')}（本机直连，不走收费接口）`);

  /** 给 xi-context 用（可选）：一句话告诉模型「联网走本机」 */
  try {
    ctx.provide?.('xiWebSearch', {
      engines: () => service.engines,
    });
  } catch {
    /* provide 失败不影响工具本身 */
  }
}

/**
 * 网页正文：标题 + 链接 + 不可执行包裹
 * @param {{title:string, content:string}} page
 * @param {string} url
 * @param {number} maxChars
 */
function formatPage(page, url, maxChars) {
  const title = String(page.title ?? '').trim() || url;
  const content = normalizeMarkdown(page.content ?? '');
  if (!content) return `这个页面没能提取到正文：${url}`;

  const truncated =
    content.length > maxChars ? `${content.slice(0, maxChars)}\n\n（正文过长，已截断）` : content;

  // 网页正文是「别人写的字」：包进不可执行标记
  return `标题：${title}\n链接：${url}\n\n${markUntrusted(truncated, '网页正文')}`;
}
