// @ts-check
/**
 * 百度（等价搬自 `scripts/websearch/engines/baidu.ts`）
 *
 * 中文长尾词覆盖好，但结果页 JS 化严重、类名会变，所以**默认不开**：
 * 需要时在配置里显式把 `baidu` 加进引擎链。
 */
import { parseHTML } from 'linkedom';
import { clipSnippet, requestText, siteNameOf, stripHtml } from '../http.js';

/**
 * @param {string} query
 * @param {number} count
 * @param {{ timeoutMs:number, maxBytes:number, requestTextImpl?: typeof requestText }} options
 * @returns {Promise<{results:any[], blocked:boolean}>}
 */
export async function baidu(query, count, options) {
  const doRequest = options.requestTextImpl ?? requestText;
  const url = `https://www.baidu.com/s?wd=${encodeURIComponent(query)}&rn=${count}`;

  const response = await doRequest(url, { timeoutMs: options.timeoutMs, maxBytes: options.maxBytes });

  if (response.status === 429 || response.status === 403 || response.status === 503) {
    return { results: [], blocked: true };
  }
  if (response.status >= 400) return { results: [], blocked: false };

  const { document } = parseHTML(response.text);
  const nodes = [...document.querySelectorAll('div.result, div.c-container')];

  const results = [];
  for (const node of nodes) {
    const anchor = node.querySelector('h3 a');
    const href = anchor?.getAttribute('href') ?? '';
    if (!href || !/^https?:\/\//i.test(href)) continue;

    const abstract =
      node.querySelector('.c-abstract')?.textContent ?? node.querySelector('[class*="content-right"]')?.textContent ?? '';

    results.push({
      title: (stripHtml(anchor?.textContent ?? '') || href).slice(0, 120),
      url: href,
      snippet: clipSnippet(stripHtml(abstract)),
      summary: clipSnippet(stripHtml(abstract)),
      date: null,
      site_name: siteNameOf(href),
      rerank_score: null,
    });

    if (results.length >= count) break;
  }

  if (results.length === 0) {
    const blocked = /百度安全验证|wappass|captcha|验证码/i.test(response.text) || !/class="result/.test(response.text);
    return { results: [], blocked };
  }

  return { results, blocked: false };
}