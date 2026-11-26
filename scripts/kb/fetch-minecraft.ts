/**
 * 抓中文 Minecraft Wiki 建本地知识库（`npm run kb:minecraft`）
 *
 * 为什么自己抓：她玩 MC 卡在「铁镐要什么材料 / 这怪怎么打」时，
 * 模型自己的常识不一定准，每次上网查又慢、还可能被搜索引擎限流。
 * 抓下来的页面转成 markdown 放 `data/knowledge/minecraft/`，
 * 由 `src/knowledge/store.ts` 切块，`kb_search` 离线可查。
 *
 * 只用已有的 devDependency（linkedom + turndown），不引新依赖。
 * 默认 1.2s 间隔、失败重试 2 次——别把 wiki 打出脾气来。
 */
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

const execFileAsync = promisify(execFile);

/** 默认抓的页面（按主题挑的，覆盖生存最常见的问题） */
const DEFAULT_PAGES = [
  '合成',
  '工作台',
  '物品',
  '方块',
  '挖掘',
  '熔炼',
  '工具',
  '武器',
  '盔甲',
  '食物',
  '生物',
  '僵尸',
  '骷髅',
  '苦力怕',
  '蜘蛛',
  '末影人',
  '矿石',
  '铁镐',
  '钻石',
  '附魔',
  '附魔台',
  '药水',
  '红石电路',
  '村庄',
  '下界',
  '末地',
  '生存模式',
  '床',
  '箱子',
  '火把',
  '船',
  '农业',
];

/**
 * 语料来源按顺序试：
 *   1. B 站 MC wiki（MediaWiki，中文，国内可直连，实测 200）；
 *   2. 官方 zh.minecraft.wiki（内容最全，但它在 Cloudflare 后面，
 *      脚本化请求经常被 403 / 人机校验挡；本地网络能过的时候会自动用上）。
 */
const SOURCES = [
  { name: 'biligame', base: 'https://wiki.biligame.com/mc/' },
  { name: 'zhwiki', base: 'https://zh.minecraft.wiki/w/' },
];

const DEFAULT_OUT = 'data/knowledge/minecraft';
/** 伪装成普通浏览器：wiki 对脚本 UA 更严格 */
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

interface Options {
  pages: string[];
  out: string;
  delayMs: number;
  /** 有值时用这个 CDP 地址开一个真浏览器抓（能过 Cloudflare 人机校验），空 = 只用 HTTP */
  cdp: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    pages: DEFAULT_PAGES,
    out: DEFAULT_OUT,
    delayMs: 1_200,
    cdp: '',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--pages' && argv[index + 1]) {
      options.pages = argv[index + 1].split(/[,，]/).map((item) => item.trim()).filter(Boolean);
      index += 1;
    } else if (arg === '--out' && argv[index + 1]) {
      options.out = argv[index + 1];
      index += 1;
    } else if (arg === '--delay' && argv[index + 1]) {
      options.delayMs = Math.max(0, Number(argv[index + 1]) || 0);
      index += 1;
    } else if (arg === '--limit' && argv[index + 1]) {
      options.pages = options.pages.slice(0, Math.max(1, Number(argv[index + 1]) || 0));
      index += 1;
    } else if (arg.startsWith('--cdp=')) {
      options.cdp = arg.slice('--cdp='.length).trim();
    } else if (arg === '--cdp') {
      const next = argv[index + 1];
      if (next && !next.startsWith('--')) {
        options.cdp = next.trim();
        index += 1;
      } else {
        // 默认连项目专用 Chrome（`npm run pc:browser` 或手工开 9222 的那个）
        options.cdp = 'http://127.0.0.1:9222';
      }
    }
  }

  return options;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/**
 * 取 HTML：先走 fetch，被 CDN 挡（567 / 403）时退回系统 curl
 *
 * 为什么需要：B 站 wiki 前置的 CDN 会按 TLS 指纹挡 Node 的 fetch（实测同一 URL
 * curl 200、fetch 567），curl 走的是另一套握手，能过。
 */
async function fetchHtml(url: string): Promise<string> {
  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: 'text/html,application/xhtml+xml',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    });
    if (response.ok) return await response.text();
    throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    if (process.platform !== 'win32') throw error;
    const { stdout } = await execFileAsync(
      'curl.exe',
      ['-s', '-L', '--max-time', '30', '-A', USER_AGENT, url],
      { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
    );
    if (!stdout || stdout.length < 200) throw error;
    return stdout;
  }
}

/** 调 CDP 的 HTTP 接口（/json/new、/json/close、/json/list） */
async function cdpHttp(base: string, path: string, method: 'GET' | 'PUT' = 'GET'): Promise<unknown> {
  const response = await fetch(`${base}${path}`, {
    method,
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`CDP ${path} → ${response.status}`);
  const text = (await response.text()).trim();
  return text ? JSON.parse(text) : null;
}

interface CdpPage {
  send: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  close: () => void;
}

/** 开一条标签页 CDP 连接（请求 / 响应按 id 配对） */
async function openCdpPage(wsUrl: string): Promise<CdpPage> {
  const socket = new WebSocket(wsUrl);
  await new Promise<void>((ok, fail) => {
    socket.addEventListener('open', () => ok(), { once: true });
    socket.addEventListener('error', () => fail(new Error('CDP 连接失败')), { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, { ok: (value: unknown) => void; fail: (error: Error) => void }>();

  socket.addEventListener('message', (event) => {
    try {
      const message = JSON.parse(String((event as MessageEvent).data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof message.id !== 'number') return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.fail(new Error(message.error.message || 'CDP 调用失败'));
      else waiter.ok(message.result);
    } catch {
      // 事件里的非 JSON 帧忽略
    }
  });

  const send = <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const id = nextId;
    nextId += 1;
    return new Promise<T>((ok, fail) => {
      pending.set(id, { ok: ok as (value: unknown) => void, fail });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };

  return { send, close: () => socket.close() };
}

/**
 * 用真浏览器（CDP）取 HTML
 *
 * 为什么需要：`zh.minecraft.wiki` 在 Cloudflare 后面，脚本化的 fetch / curl 一律被拦
 * （403 或「Please wait」挑战页），只有过了人机校验的浏览器能拿到正文。
 * 这里开一个标签页、等 `.mw-parser-output` 出现，再把 DOM 拿回来——不走网络抓取这条路。
 */
async function fetchHtmlViaCdp(url: string, base: string): Promise<string> {
  const target = (await cdpHttp(base, `/json/new?${encodeURIComponent(url)}`, 'PUT')) as
    | { id?: string; webSocketDebuggerUrl?: string }
    | null;
  if (!target?.webSocketDebuggerUrl || !target.id) throw new Error('浏览器没有给出调试通道');

  const page = await openCdpPage(target.webSocketDebuggerUrl);
  try {
    await page.send('Page.enable');

    // 注意：新版 wiki 顶上还有一个很短的 `.mw-parser-output`（迁移公告），
    // 直接取第一个会拿到那 68 个字的公告；正文在 `#mw-content-text` 里面
    const probe = `(() => {
      const el = document.querySelector('#mw-content-text .mw-parser-output') || document.querySelector('#mw-content-text');
      const text = el ? (el.innerText || '').trim() : '';
      return {
        ready: text.length > 800,
        title: document.title || '',
        hint: text.slice(0, 80),
      };
    })()`;

    const deadline = Date.now() + 60_000;
    let lastHint = '';
    while (Date.now() < deadline) {
      await sleep(1_500);
      const result = await page.send<{ result?: { value?: { ready?: boolean; title?: string; hint?: string } } }>(
        'Runtime.evaluate',
        { expression: probe, returnByValue: true },
      );
      const value = result?.result?.value;
      lastHint = value?.hint ?? '';
      if (value?.ready) {
        const html = await page.send<{ result?: { value?: string } }>('Runtime.evaluate', {
          expression: 'document.documentElement.outerHTML',
          returnByValue: true,
        });
        const outer = html?.result?.value ?? '';
        if (outer.length < 500) throw new Error('浏览器拿到的页面是空的');
        return outer;
      }
    }

    throw new Error(`60 秒内没等到正文（浏览器里可能还停在人机校验页：${lastHint.slice(0, 60)}）`);
  } finally {
    page.close();
    await cdpHttp(base, `/json/close/${target.id}`).catch(() => undefined);
  }
}

/** HTML → 干净的 markdown（去掉编辑链接 / 导航框 / 脚注这些会稀释检索的东西） */
function toMarkdown(html: string): string | null {
  const { document } = parseHTML(html);
  const content =
    document.querySelector('#mw-content-text .mw-parser-output') ??
    document.querySelector('#mw-content-text') ??
    document.querySelector('.mw-body-content') ??
    document.querySelector('main') ??
    // 兜底：多个 .mw-parser-output 时取最长的那个（顶上的公告块很短，别选中它）
    [...document.querySelectorAll('.mw-parser-output')].sort(
      (left, right) => (right.textContent?.length ?? 0) - (left.textContent?.length ?? 0),
    )[0];
  if (!content) return null;

  for (const node of content.querySelectorAll(
    '.mw-editsection, .navbox, .noprint, .reference, #toc, .toc, style, script, ' +
      '.mw-references-wrap, .navbox-styles, .printfooter, .mw-jump-link',
  )) {
    node.remove();
  }

  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });
  return turndown
    .turndown(content.innerHTML ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 抓一个页面并转成 markdown（每个来源 × 每种取法都试一次） */
async function fetchPage(title: string, options: Options): Promise<string | null> {
  /*
   * 浏览器模式优先官方 wiki：既然人机校验已经过了，官方内容比 B 站镜像全
   * （B 站那边「熔炼」这种页面是空的）。HTTP 模式反过来，B 站能直连。
   */
  const sources = options.cdp ? [...SOURCES].reverse() : SOURCES;

  for (const source of sources) {
    const url = `${source.base}${encodeURIComponent(title)}`;
    const strategies: Array<'cdp' | 'http'> = options.cdp ? ['cdp', 'http'] : ['http'];

    for (const strategy of strategies) {
      try {
        const html = strategy === 'cdp' ? await fetchHtmlViaCdp(url, options.cdp) : await fetchHtml(url);
        const body = toMarkdown(html);
        if (body === null) throw new Error('没有找到正文容器');
        if (body.length < 120) throw new Error('正文太短，可能被拦或页面结构变了');
        // 反爬中间页长得像正文：不拦住会把「Enable JavaScript」写进知识库
        if (/Enable JavaScript and cookies|quick browser check|You can't perform this request|cf_chl|Just a moment/i.test(body)) {
          throw new Error('被反爬中间页挡住');
        }
        return `# ${title}\n\n> 来源：${url}\n\n${body}\n`;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`  ${source.name}/${strategy} 失败（${message}）`);
      }
    }
  }

  return null;
}

/** 文件名：保留中文，去掉 Windows 不允许的字符 */
function fileNameOf(title: string): string {
  return `${title.replace(/[\\/:*?"<>|]/g, '_')}.md`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const out = resolve(options.out);
  await mkdir(out, { recursive: true });

  console.log(
    `抓取 ${options.pages.length} 个页面 → ${out}` +
      (options.cdp ? `（浏览器模式：${options.cdp}）` : ''),
  );
  let ok = 0;
  let failed = 0;

  for (const [index, title] of options.pages.entries()) {
    process.stdout.write(`[${index + 1}/${options.pages.length}] ${title} … `);
    const markdown = await fetchPage(title, options);
    if (!markdown) {
      failed += 1;
    } else {
      await writeFile(join(out, fileNameOf(title)), markdown, 'utf8');
      ok += 1;
      console.log(`ok（${Math.round(markdown.length / 1024)}KB）`);
    }
    if (index < options.pages.length - 1) await sleep(options.delayMs);
  }

  console.log(`\n完成：${ok} 个成功，${failed} 个跳过`);
  console.log('下一步：跑 npm run kb:check 看检索效果（或直接重启机器人，启动时会自动载入）');
}

main().catch((error) => {
  console.error('抓取失败：', error);
  process.exitCode = 1;
});
