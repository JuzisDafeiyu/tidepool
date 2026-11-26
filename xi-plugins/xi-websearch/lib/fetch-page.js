// @ts-check
/**
 * 正文抓取：HTML → Markdown（等价搬自 `scripts/websearch/fetch-page.ts`）
 *
 * 为什么用 linkedom 而不是 jsdom：只需要「读」，不执行脚本；linkedom 体积小、Node 下更快。
 * Readability 抽不出正文时退回「最大文本块启发式」。
 *
 * 安全底线：只抓 http/https 公网地址，跳转逐跳校验，响应体设上限。
 * 空正文不许当成功返回 —— 否则模型会以为「这页什么也没写」。
 */
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { isPublicHttpUrl, requestText } from './http.js';

/** 抓取失败：带 HTTP 语义状态码，由工具层转成一句人话 */
export class FetchError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {string} rawUrl
 * @param {{ timeoutMs:number, maxBytes:number, maxChars:number, requestTextImpl?: typeof requestText, lookupImpl?: typeof import('node:dns/promises').lookup }} options
 * @returns {Promise<{title:string, content:string}>}
 */
export async function fetchPage(rawUrl, options) {
  const checked = await isPublicHttpUrl(rawUrl, { lookupImpl: options.lookupImpl });
  if (!checked.ok) throw new FetchError(400, /** @type {any} */ (checked).reason);

  const doRequest = options.requestTextImpl ?? requestText;
  /** @type {Awaited<ReturnType<typeof requestText>>} */
  let response;
  try {
    response = await doRequest(checked.url.toString(), {
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      lookupImpl: options.lookupImpl,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/timeout|aborted|The operation was aborted/i.test(message)) {
      throw new FetchError(504, '页面打开太慢，超时了');
    }
    throw new FetchError(502, `打开这个页面失败了（${message.slice(0, 80)}）`);
  }

  if (response.status === 401 || response.status === 403) {
    throw new FetchError(422, '这个页面不让抓（可能要求登录）');
  }
  if (response.status >= 400) {
    throw new FetchError(422, `这个页面打不开（HTTP ${response.status}）`);
  }

  const contentType = String(response.contentType ?? '').toLowerCase();
  const looksHtml = contentType.includes('html') || contentType.includes('xml');
  const looksText = contentType.startsWith('text/') || contentType.includes('json');
  if (contentType && !looksHtml && !looksText) {
    throw new FetchError(415, '这个地址不是网页（不是 HTML / 纯文本）');
  }

  const parsed = extract(response.text);
  if (!parsed.content || parsed.content.length < 80) {
    throw new FetchError(422, '这个页面没能提取到正文');
  }

  return {
    title: parsed.title || response.finalUrl,
    content: parsed.content.slice(0, options.maxChars),
  };
}

/** 抽正文 + 转 Markdown */
export function extract(html) {
  /** @type {any} */
  let document = null;
  let title = '';
  let body = '';

  try {
    const dom = parseHTML(html);
    document = dom.document;

    const reader = new Readability(document);
    const article = reader.parse();

    if (article?.content) {
      title = article.title ?? '';
      body = article.content;
    } else {
      title = textOf(document.querySelector('title'));
      body = largestBlock(document);
    }
  } catch {
    // 解析器自己崩了：下面用正则兜底，至少别整条能力挂掉
  }

  if (!body) {
    title = title || /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '';
    body = html;
  }

  const markdown = toMarkdown(body);
  return { title: String(title).trim(), content: cleanup(markdown) };
}

/** 启发式：取 <article> / <main> / 文本最长的那个 <div> */
function largestBlock(document) {
  const candidates = [...document.querySelectorAll('article, main'), ...document.querySelectorAll('div')];

  let best = '';
  let bestLength = 0;
  for (const node of candidates) {
    const text = node.textContent ?? '';
    if (text.length > bestLength) {
      bestLength = text.length;
      best = node.outerHTML ?? text;
    }
  }

  return best || document.body?.innerHTML || '';
}

function textOf(node) {
  return (node?.textContent ?? '').trim();
}

/** HTML → Markdown */
function toMarkdown(html) {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
  });

  service.remove(['script', 'style', 'nav', 'footer', 'aside', 'iframe', 'noscript']);

  try {
    return service.turndown(html);
  } catch {
    return html;
  }
}

/** 清洗：连续空行压成一个、行尾空白去掉 */
function cleanup(markdown) {
  return String(markdown ?? '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}