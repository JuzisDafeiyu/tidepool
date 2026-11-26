// @ts-check
/**
 * Bing RSS（等价搬自 `scripts/websearch/engines/bing-rss.ts`）
 *
 * 结构化 XML，不受 CSS 类名改版影响，是稳定性最好的一路；
 * 摘要里会夹 HTML 片段，要先转纯文本。
 */
import { clipSnippet, decodeEntities, requestText, siteNameOf, stripHtml } from '../http.js';

/**
 * @param {string} query
 * @param {number} count
 * @param {{ timeoutMs:number, maxBytes:number, requestTextImpl?: typeof requestText }} options
 * @returns {Promise<{results:any[], blocked:boolean}>}
 */
export async function bingRss(query, count, options) {
  const doRequest = options.requestTextImpl ?? requestText;
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss`;

  const response = await doRequest(url, { timeoutMs: options.timeoutMs, maxBytes: options.maxBytes });

  if (response.status === 429 || response.status === 403 || response.status === 503) {
    return { results: [], blocked: true };
  }
  if (response.status >= 400) return { results: [], blocked: false };

  const items = [...response.text.matchAll(/<item>([\s\S]*?)<\/item>/gi)];
  const results = [];

  for (const match of items) {
    const block = match[1] ?? '';
    const title = extract(block, 'title');
    const link = decodeEntities(extract(block, 'link'));
    if (!link || !/^https?:\/\//i.test(link)) continue;

    const description = stripHtml(extract(block, 'description'));
    const pubDate = extract(block, 'pubDate');

    results.push({
      title: (stripHtml(title) || link).slice(0, 120),
      url: link,
      snippet: clipSnippet(description),
      summary: clipSnippet(description),
      date: toIsoDate(pubDate),
      site_name: siteNameOf(link),
      rerank_score: null,
    });

    if (results.length >= count) break;
  }

  // RSS 是结构化的：0 条就是真的 0 条（除非整段响应不像 RSS）
  if (results.length === 0 && !/<rss|<channel/i.test(response.text)) {
    return { results: [], blocked: true };
  }

  return { results, blocked: false };
}

/** 从 item 块里抠一个标签的内容（RSS 字段简单，不值得上 XML 解析器） */
function extract(block, tag) {
  const matched = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  return matched?.[1]?.trim() ?? '';
}

/**
 * pubDate 转 ISO 字符串。解析不了就回 null——不能直接 toISOString()：
 * 非法日期会抛 `RangeError: Invalid time value`，把整条引擎打挂（实测 bing_rss 就会这样）。
 */
function toIsoDate(raw) {
  if (!raw) return null;
  const time = new Date(raw);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}