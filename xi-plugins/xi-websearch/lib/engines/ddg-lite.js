// @ts-check
/**
 * DuckDuckGo Lite（等价搬自 `scripts/websearch/engines/ddg-lite.ts`）
 *
 * 国内直连基本不通；境外环境 / 代理下很稳，所以做成「可配」而不是写死默认。
 */
import { parseHTML } from 'linkedom';
import { clipSnippet, requestText, siteNameOf, stripHtml } from '../http.js';

/**
 * @param {string} query
 * @param {number} count
 * @param {{ timeoutMs:number, maxBytes:number, requestTextImpl?: typeof requestText }} options
 * @returns {Promise<{results:any[], blocked:boolean}>}
 */
export async function ddgLite(query, count, options) {
  const doRequest = options.requestTextImpl ?? requestText;
  const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;

  const response = await doRequest(url, { timeoutMs: options.timeoutMs, maxBytes: options.maxBytes });

  if (response.status === 429 || response.status === 403 || response.status === 503) {
    return { results: [], blocked: true };
  }
  if (response.status >= 400) return { results: [], blocked: false };

  const { document } = parseHTML(response.text);
  const links = [...document.querySelectorAll('a.result-link')];
  const snippets = [...document.querySelectorAll('td.result-snippet')];

  const results = [];
  links.forEach((anchor, index) => {
    const href = anchor.getAttribute('href') ?? '';
    if (!href || !/^https?:\/\//i.test(href)) return;
    if (results.length >= count) return;

    const snippet = stripHtml(snippets[index]?.textContent ?? '');
    results.push({
      title: (stripHtml(anchor.textContent ?? '') || href).slice(0, 120),
      url: href,
      snippet: clipSnippet(snippet),
      summary: clipSnippet(snippet),
      date: null,
      site_name: siteNameOf(href),
      rerank_score: null,
    });
  });

  if (results.length === 0) {
    const blocked = /captcha|anomaly|unusual traffic|人机验证/i.test(response.text) || !/result-link/i.test(response.text);
    return { results: [], blocked };
  }

  return { results, blocked: false };
}