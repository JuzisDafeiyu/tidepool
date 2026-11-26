/**
 * 正文抓取：HTML → Markdown
 *
 * 为什么用 linkedom 而不是 jsdom：本项目只需要「读」，不需要执行脚本；
 * linkedom 体积小、Node 下更快。Readability 抽不出正文时退回「最大文本块启发式」。
 *
 * 安全底线：只抓 http/https 公网地址，跳转逐跳校验，响应体设上限。
 * 空正文不许当成功返回 —— 否则模型会以为「这页什么也没写」。
 */
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { isPublicHttpUrl, requestText } from './http.js';

export interface PageContent {
  title: string;
  content: string;
}

/** 抓取失败时抛出，由 server 转成 4xx / 5xx + 可读文案 */
export class FetchError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function fetchPage(
  rawUrl: string,
  options: { timeoutMs: number; maxBytes: number; maxChars: number },
): Promise<PageContent> {
  const checked = await isPublicHttpUrl(rawUrl);
  if (!checked.ok) throw new FetchError(400, checked.reason);

  let response;
  try {
    response = await requestText(checked.url.toString(), {
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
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

  const contentType = response.contentType.toLowerCase();
  const looksHtml = contentType.includes('html') || contentType.includes('xml');
  const looksText = contentType.startsWith('text/') || contentType.includes('json');
  if (contentType && !looksHtml && !looksText) {
    throw new FetchError(415, '这个地址不是网页（不是 HTML / 纯文本）');
  }

  const html = response.text;
  const parsed = extract(html);

  if (!parsed.content || parsed.content.length < 80) {
    throw new FetchError(422, '这个页面没能提取到正文');
  }

  return {
    title: parsed.title || response.finalUrl,
    content: parsed.content.slice(0, options.maxChars),
  };
}

/** 抽正文 + 转 Markdown */
function extract(html: string): { title: string; content: string } {
  let document: Document | null = null;
  let title = '';
  let body = '';

  try {
    const dom = parseHTML(html);
    document = dom.document as unknown as Document;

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
    title = title || (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '');
    body = html;
  }

  const markdown = toMarkdown(body);
  return { title: title.trim(), content: cleanup(markdown) };
}

/** 启发式：取 <article> / <main> / 文本最长的那个 <div> */
function largestBlock(document: Document): string {
  const candidates = [
    ...document.querySelectorAll('article, main'),
    ...document.querySelectorAll('div'),
  ];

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

function textOf(node: Element | null): string {
  return (node?.textContent ?? '').trim();
}

/** HTML → Markdown */
function toMarkdown(html: string): string {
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
function cleanup(markdown: string): string {
  return markdown
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
