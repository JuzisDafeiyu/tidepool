// @ts-check
/**
 * Bing HTML 结果页（等价搬自 `scripts/websearch/engines/bing-html.ts`）
 *
 * DOM 选择器与浏览器版同源（`li.b_algo` / `h2 a` / `.b_caption p`）。
 */
import { parseHTML } from 'linkedom';
import { clipSnippet, requestText, siteNameOf, stripHtml } from '../http.js';

/**
 * @param {string} query
 * @param {number} count
 * @param {{ timeoutMs:number, maxBytes:number, requestTextImpl?: typeof requestText }} options
 * @returns {Promise<{results:any[], blocked:boolean}>}
 */
export async function bingHtml(query, count, options) {
  const doRequest = options.requestTextImpl ?? requestText;
  const url =
    `https://www.bing.com/search?q=${encodeURIComponent(query)}` + `&count=${count}&setlang=zh-CN&mkt=zh-CN`;

  const response = await doRequest(url, { timeoutMs: options.timeoutMs, maxBytes: options.maxBytes });

  // 限流 / 拒绝：明确告诉调度层「被拦了」，别当成没搜到
  if (response.status === 429 || response.status === 403 || response.status === 503) {
    return { results: [], blocked: true };
  }
  if (response.status >= 400) return { results: [], blocked: false };

  const { document } = parseHTML(response.text);
  const nodes = [...document.querySelectorAll('li.b_algo')];

  const results = [];
  for (const node of nodes) {
    // 广告块跳过：进上下文只会浪费 token
    const className = node.getAttribute('class') ?? '';
    if (className.includes('b_ad') || node.getAttribute('data-bm-part')) continue;

    const anchor = node.querySelector('h2 a');
    const href = anchor?.getAttribute('href') ?? '';
    if (!href || !/^https?:\/\//i.test(href)) continue;

    const title = stripHtml(anchor?.textContent ?? '') || href;
    const caption = node.querySelector('.b_caption p')?.textContent ?? node.querySelector('p')?.textContent ?? '';

    results.push({
      title: title.slice(0, 120),
      url: href,
      snippet: clipSnippet(stripHtml(caption)),
      summary: clipSnippet(stripHtml(caption)),
      date: null,
      site_name: siteNameOf(href),
      rerank_score: null,
    });

    if (results.length >= count) break;
  }

  // 200 却一个结果节点都没有：要么被验证页接管，要么真没结果 —— 按被拦处理（红线：被拦 ≠ 没搜到）
  if (results.length === 0) {
    const blocked =
      /验证码|captcha|unusual traffic|人机验证/i.test(response.text) || !/b_algo/i.test(response.text);
    return { results: [], blocked };
  }

  return { results, blocked: false };
}