// @ts-check
/**
 * 浏览器接管层（等价搬自旧栈 `src/pc/browser.ts`）：CDP 直连专用 Chrome 实例
 *
 * 为什么单独开一个浏览器：
 *   - 独立 --user-data-dir，不抢橘子日常会话，也不抢占鼠标；
 *   - 结果来自 DOM，不是截图，失败能说清原因，token 也更省。
 *
 * 只暴露语义动作（打开 / 搜索 / 抽取 / 点击 / 填表 / 截图），
 * **不接受模型传来的 JS**——所有表达式都写死在这里。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { resolve } from 'node:path';
import { CdpSession } from './cdp.js';

/** 探活结果缓存时长：别每条消息都探一次 */
const PROBE_CACHE_MS = 60_000;
/** 探活超时：3 秒内连不上就算「电脑没空」 */
const PROBE_TIMEOUT_MS = 3_000;
/** 启动后等端口的最长时间 */
const LAUNCH_WAIT_MS = 10_000;

export class PcBrowser {
  /**
   * @param {{cfg:any, logger:any}} options
   */
  constructor(options) {
    this.cfg = options.cfg;
    this.logger = options.logger;
    /** @type {Map<string, CdpSession>} */
    this.sessions = new Map();
    /** @type {{at:number, value:{ok:boolean, browser?:string, error?:string}}|null} */
    this.probeCache = null;
    /** @type {Promise<void>|null} */
    this.launching = null;
  }

  get base() {
    const custom = String(this.cfg.browserCdpUrl ?? '').trim();
    return (custom || `http://127.0.0.1:${this.cfg.browserPort}`).replace(/\/+$/, '');
  }

  get timeoutMs() {
    return Math.max(3_000, Number(this.cfg.browserTimeoutMs) || 15_000);
  }

  /** 探活：3 秒内拿不到 /json/version 就算不可用 */
  async probe(force = false) {
    if (!force && this.probeCache && Date.now() - this.probeCache.at < PROBE_CACHE_MS) {
      return this.probeCache.value;
    }

    /** @type {{ok:boolean, browser?:string, error?:string}} */
    let value;
    try {
      const info = asRecord(await this.httpJson('/json/version', PROBE_TIMEOUT_MS));
      const browser = info?.Browser;
      value = { ok: true, browser: typeof browser === 'string' ? browser : 'unknown' };
    } catch (error) {
      value = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    this.probeCache = { at: Date.now(), value };
    return value;
  }

  /** 保证有一个能连的实例：不通就起一个，起完再等端口 */
  async ensure() {
    if (this.cfg.browserEnabled !== true) {
      throw new Error('浏览器通道没开（插件配置 browserEnabled=true 才允许）');
    }
    if ((await this.probe()).ok) return;

    if (!this.launching) {
      this.launching = this.launch().finally(() => {
        this.launching = null;
      });
    }
    await this.launching;

    const deadline = Date.now() + LAUNCH_WAIT_MS;
    while (Date.now() < deadline) {
      if ((await this.probe(true)).ok) return;
      await sleep(400);
    }
    const last = await this.probe(true);
    throw new Error(`专用浏览器没起来：${last.error ?? '端口一直没响应'}`);
  }

  /** 列标签页 */
  async tabs() {
    await this.ensure();
    const list = await this.httpJson('/json/list');
    if (!Array.isArray(list)) return [];

    /** @type {Array<{id:string,title:string,url:string}>} */
    const tabs = [];
    for (const item of list) {
      const tab = toTab(item);
      if (!tab || tab.url.startsWith('devtools://')) continue;
      tabs.push(tab);
    }
    return tabs;
  }

  /** 打开网址；newTab=false 时在当前标签页跳转 */
  async open(url, newTab = true) {
    const target = normalizeUrl(url);
    await this.ensure();

    /** @type {string} */
    let tabId;
    if (newTab) {
      tabId = await this.createTab(target);
    } else {
      const current = await this.currentTab();
      tabId = current.id;
      await this.navigate(tabId, target);
    }

    /*
     * 兜底：新版 Chrome（尤其 headless）有时会「新建了标签页但没吃 URL」，停在 about:blank。
     * 不补这一步的话上层会以为「打开成功」，读到的是一张空白页（20261106 真机空跑踩到）。
     */
    try {
      const opened = await this.pageInfo(tabId);
      if (!opened.url || opened.url === 'about:blank') await this.navigate(tabId, target);
    } catch {
      await this.navigate(tabId, target).catch(() => {});
    }

    await this.waitReady(tabId);
    return await this.pageInfo(tabId);
  }

  /** 当前标签页跳转 */
  async navigate(tabId, url) {
    const target = normalizeUrl(url);
    const session = await this.attach(tabId);
    await session.send('Page.enable', {}, this.timeoutMs);
    await session.send('Page.navigate', { url: target }, this.timeoutMs);
  }

  /** 后退 */
  async back(tabId) {
    const tab = await this.resolveTab(tabId);
    await this.evaluate(tab.id, '(() => { history.back(); return true; })()');
    await sleep(400);
    await this.waitReady(tab.id);
    return await this.pageInfo(tab.id);
  }

  /** 关标签页 */
  async close(tabId) {
    const session = this.sessions.get(tabId);
    if (session) {
      session.close();
      this.sessions.delete(tabId);
    }
    await this.httpJson(`/json/close/${encodeURIComponent(tabId)}`);
  }

  /**
   * 页内滚动（信息流翻页用）
   *
   * 只做「往下 / 往上滚一段」：表达式全写死在这里，**不接受模型传来的 JS**
   * （和 click / fill 同一口径）。返回「走了多少、到顶到底没有」，她才知道该不该再翻。
   *
   * 传了 selector 时优先滚那个元素所在的滚动容器（评论面板这类内部滚动条）；
   * 不传就滚整页。两种都用 `scrollTop` 直接赋值——`window.scrollBy` 在有内部容器时会滚错。
   *
   * @param {string} [tabId]
   * @param {'down'|'up'} [direction]
   * @param {number} [amount] 一次滚多少像素（100~3000，默认 800 ≈ 一屏）
   * @param {string} [selector]
   * @returns {Promise<{page:any, moved:number, top:number, max:number, atTop:boolean, atBottom:boolean, where:string}>}
   */
  async scroll(tabId, direction = 'down', amount = 800, selector = '') {
    const tab = await this.resolveTab(tabId);
    const step = Math.max(100, Math.min(3000, Number(amount) || 800));
    const delta = String(direction ?? 'down').toLowerCase() === 'up' ? -step : step;
    const sel = String(selector ?? '').trim();

    const expression = `(() => {
      const delta = ${delta};
      const sel = ${JSON.stringify(sel)};
      const pageScroller = document.scrollingElement || document.documentElement || document.body;
      let scroller = pageScroller;
      if (sel) {
        let node = document.querySelector(sel);
        while (node && node !== document.documentElement && node !== document.body) {
          const style = window.getComputedStyle(node);
          if (/(auto|scroll)/.test(String(style.overflowY)) && node.scrollHeight > node.clientHeight + 2) {
            scroller = node;
            break;
          }
          node = node.parentElement;
        }
      }
      if (!scroller) return { moved: 0, top: 0, max: 0, atTop: true, atBottom: true, where: 'none' };
      const before = Number(scroller.scrollTop) || 0;
      scroller.scrollTop = before + delta;
      const after = Number(scroller.scrollTop) || 0;
      const max = Math.max(0, Number(scroller.scrollHeight || 0) - Number(scroller.clientHeight || 0));
      return {
        moved: Math.round(after - before),
        top: Math.round(after),
        max: Math.round(max),
        atTop: after <= 4,
        atBottom: max > 0 && after >= max - 4,
        where: scroller === pageScroller ? 'page' : 'panel',
      };
    })()`;

    const result = (await this.evaluate(tab.id, expression)) ?? {};
    await sleep(300);
    return {
      page: await this.pageInfo(tab.id),
      moved: Number(result.moved) || 0,
      top: Number(result.top) || 0,
      max: Number(result.max) || 0,
      atTop: result.atTop === true,
      atBottom: result.atBottom === true,
      where: String(result.where ?? 'page'),
    };
  }

  /** 点：先按 CSS 选择器找，找不到再按可见文字找 */
  async click(tabId, target) {
    const tab = await this.resolveTab(tabId);
    const expression = `(() => {
      const needle = ${JSON.stringify(String(target))};
      const norm = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      let el = null;
      try { el = document.querySelector(needle); } catch (error) { el = null; }
      if (!el) {
        const all = Array.from(document.querySelectorAll('a,button,input,[role="button"],[role="link"],li,span,label,div'));
        el = all.find((item) => norm(item.innerText) === needle) || all.find((item) => norm(item.innerText).includes(needle)) || null;
      }
      if (!el) return { ok: false, text: '' };
      el.scrollIntoView({ block: 'center' });
      el.click();
      return { ok: true, text: norm(el.innerText || el.value || '').slice(0, 80) };
    })()`;

    const result = await this.evaluate(tab.id, expression);
    if (!result?.ok) throw new Error(`页面上没找到「${target}」`);

    return { tab, text: result.text || String(target) };
  }

  /** 填表单：走原生 setter，React 一类的受控组件也能收到 */
  async fill(tabId, selector, value) {
    const tab = await this.resolveTab(tabId);
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(String(selector))});
      if (!el) return { ok: false };
      el.focus();
      if (el.isContentEditable) {
        el.textContent = ${JSON.stringify(String(value))};
      } else {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, ${JSON.stringify(String(value))});
        else el.value = ${JSON.stringify(String(value))};
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    })()`;

    const result = await this.evaluate(tab.id, expression);
    if (!result?.ok) throw new Error(`页面上没找到输入框「${selector}」`);
    return { tab, selector: String(selector) };
  }

  /** 读正文 */
  async extractText(tabId, selector) {
    const tab = await this.resolveTab(tabId);
    const target = String(selector ?? '').trim();
    const expression = target
      ? `(() => { const el = document.querySelector(${JSON.stringify(target)}); return el ? el.innerText : null; })()`
      : `(() => document.body ? document.body.innerText : '')()`;

    const raw = await this.evaluate(tab.id, expression);
    if (raw === null) throw new Error(`页面上没找到「${target}」`);

    const page = await this.pageInfo(tab.id);
    const limit = Math.max(500, Number(this.cfg.browserMaxText) || 6_000);
    const text = String(raw || '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const truncated = text.length > limit;
    return { page, text: truncated ? `${text.slice(0, limit)}\n\n……（后面还有，已截断）` : text, truncated };
  }

  /** 读链接（`selector` 是一个**容器**：扫它里面的 <a>；不传扫整页） */
  async extractLinks(tabId, selector) {
    const tab = await this.resolveTab(tabId);
    const scope = String(selector ?? '').trim()
      ? `document.querySelector(${JSON.stringify(String(selector))})`
      : 'document';
    const expression = `(() => {
      const scope = ${scope};
      if (!scope) return null;
      const seen = new Set();
      const out = [];
      for (const a of Array.from(scope.querySelectorAll('a[href]'))) {
        const url = a.href;
        if (!url || seen.has(url)) continue;
        if (!/^https?:/i.test(url)) continue;
        seen.add(url);
        const text = String(a.innerText || '').replace(/\\s+/g, ' ').trim();
        if (!text) continue;
        out.push({ text: text.slice(0, 120), url });
        if (out.length >= 40) break;
      }
      return out;
    })()`;

    const result = await this.evaluate(tab.id, expression);
    if (result === null) throw new Error(`页面上没找到「${selector}」`);
    return result ?? [];
  }

  /**
   * 读一批**符合选择器本身的**链接（多元素版）。
   *
   * `extractLinks` 的 selector 是「一个容器」；信息流里的视频卡片没有共同容器、
   * 又常常排在页头之后（页头那 40 条链接会把 `extractLinks` 的名额吃光），
   * 所以这里直接扫 `document.querySelectorAll(selector)`——例如 `a[href*="/video/BV"]`。
   *
   * @param {string} tabId
   * @param {string} selector
   * @param {number} [limit] 最多几条（1~120，默认 60）
   * @returns {Promise<Array<{text:string, url:string}>>}
   */
  async extractAnchors(tabId, selector, limit = 60) {
    const tab = await this.resolveTab(tabId);
    const sel = String(selector ?? '').trim();
    if (!sel) throw new Error('要读哪一批链接？给一个 CSS 选择器');
    const cap = Math.max(1, Math.min(120, Number(limit) || 60));

    const expression = `(() => {
      const seen = new Set();
      const out = [];
      for (const a of Array.from(document.querySelectorAll(${JSON.stringify(sel)}))) {
        const url = a.href;
        if (!url || seen.has(url)) continue;
        if (!/^https?:/i.test(url)) continue;
        seen.add(url);
        const text = String(a.innerText || a.getAttribute('aria-label') || a.title || '')
          .replace(/\\s+/g, ' ')
          .trim();
        out.push({ text: text.slice(0, 160), url });
        if (out.length >= ${cap}) break;
      }
      return out;
    })()`;

    return (await this.evaluate(tab.id, expression)) ?? [];
  }

  /**
   * 读一批「卡片」：每张卡取它的链接 + 卡里的文字行（原样，不做判断）。
   *
   * 信息流（B 站首页/热门）不是干净的链接列表：标题、播放量、时长、up 主挤在同一个卡片里，
   * 而且卡片的 `<a>` 里常常只有播放量。所以这里只负责把每张卡的**链接和几行文字**抠出来，
   * 「哪一行是标题」交给上层（`xi-video/lib/browse.js` 的 `parseCards`）。
   *
   * @param {string} tabId
   * @param {string} cardSelector 卡片选择器，例如 `.bili-video-card`
   * @param {{ linkSelector?:string, limit?:number }} [options]
   * @returns {Promise<Array<{url:string, lines:string[]}>>}
   */
  async extractCards(tabId, cardSelector, options = {}) {
    const tab = await this.resolveTab(tabId);
    const cardSel = String(cardSelector ?? '').trim();
    if (!cardSel) throw new Error('要读哪一批卡片？给一个 CSS 选择器');
    const linkSel = String(options.linkSelector ?? 'a[href]').trim() || 'a[href]';
    const cap = Math.max(1, Math.min(60, Number(options.limit) || 30));

    const expression = `(() => {
      const out = [];
      const seen = new Set();
      for (const card of Array.from(document.querySelectorAll(${JSON.stringify(cardSel)}))) {
        const link = card.querySelector(${JSON.stringify(linkSel)});
        const url = link ? link.href : '';
        if (!url || seen.has(url)) continue;
        if (!/^https?:/i.test(url)) continue;
        seen.add(url);
        const lines = String(card.innerText || '')
          .split('\\n')
          .map((line) => line.replace(/\\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 8);
        out.push({ url, lines });
        if (out.length >= ${cap}) break;
      }
      return out;
    })()`;

    return (await this.evaluate(tab.id, expression)) ?? [];
  }

  /** 读表格：最多 3 张表，每张 20 行、8 列 */
  async extractTables(tabId) {
    const tab = await this.resolveTab(tabId);
    const expression = `(() => {
      return Array.from(document.querySelectorAll('table')).slice(0, 3).map((table) =>
        Array.from(table.querySelectorAll('tr')).slice(0, 20).map((row) =>
          Array.from(row.querySelectorAll('th,td')).slice(0, 8).map((cell) =>
            String(cell.innerText || '').replace(/\\s+/g, ' ').trim()
          )
        )
      );
    })()`;

    return (await this.evaluate(tab.id, expression)) ?? [];
  }

  /** 搜索：打开搜索引擎结果页，抽结构化结果 */
  async search(query, engine) {
    const keyword = String(query ?? '').trim();
    if (!keyword) throw new Error('要搜什么？');
    const name = String(engine || this.cfg.browserSearchEngine || 'bing').toLowerCase() === 'baidu' ? 'baidu' : 'bing';
    const url =
      name === 'baidu'
        ? `https://www.baidu.com/s?wd=${encodeURIComponent(keyword)}`
        : `https://www.bing.com/search?q=${encodeURIComponent(keyword)}`;

    const page = await this.open(url, true);
    await sleep(300);
    const hits = await this.searchHits(page.tabId, name);
    return { page, hits, engine: name };
  }

  /** 页面截图（PNG；这一批不压 JPEG） */
  async screenshot(tabId) {
    const tab = await this.resolveTab(tabId);
    const session = await this.attach(tab.id);
    const reply = await session.send('Page.captureScreenshot', { format: 'png' }, this.timeoutMs);
    const data = reply.data ?? '';
    if (!data) throw new Error('页面截图失败');
    const png = Buffer.from(data, 'base64');
    return { page: await this.pageInfo(tab.id), png };
  }

  /** 把截图存到 shotDir，返回路径（没有发送通道时用） */
  async saveScreenshot(tabId) {
    const shot = await this.screenshot(tabId);
    await fs.mkdir(this.cfg.shotDir, { recursive: true });
    const file = resolve(this.cfg.shotDir, `page-${Date.now()}.png`);
    await fs.writeFile(file, shot.png);
    return { page: shot.page, png: shot.png, path: file };
  }

  /** 关掉整个专用实例（自排障用；日常运行不需要） */
  async shutdown() {
    try {
      const info = asRecord(await this.httpJson('/json/version', PROBE_TIMEOUT_MS));
      const wsUrl = info?.webSocketDebuggerUrl;
      if (typeof wsUrl !== 'string' || !wsUrl) return;
      const session = await CdpSession.open(wsUrl, PROBE_TIMEOUT_MS);
      await session.send('Browser.close', {}, PROBE_TIMEOUT_MS);
      session.close();
    } catch {
      // 已经关掉了
    } finally {
      for (const session of this.sessions.values()) session.close();
      this.sessions.clear();
      this.probeCache = null;
    }
  }

  /** 等某个选择器出现；返回是否等到 */
  async waitFor(tabId, selector, timeoutMs) {
    const tab = await this.resolveTab(tabId);
    const limit = Math.min(Math.max(Number(timeoutMs) || 5_000, 500), 30_000);
    const deadline = Date.now() + limit;
    const expression = `(() => Boolean(document.querySelector(${JSON.stringify(String(selector))})))()`;

    while (Date.now() < deadline) {
      if (await this.evaluate(tab.id, expression)) return true;
      await sleep(200);
    }
    return false;
  }

  // ---------- 内部实现 ----------

  async launch() {
    if (String(this.cfg.browserCdpUrl ?? '').trim()) {
      throw new Error('配置的是外部 CDP 地址（PC_BROWSER_CDP_URL），但它连不上，我这边不替你启动');
    }

    const executable = this.cfg.browserExecutable || detectBrowserExecutable();
    if (!executable) {
      throw new Error('找不到 Chrome / Edge，请在插件配置里配 browserExecutable 指向浏览器 exe');
    }

    const userDataDir = resolve(String(this.cfg.browserUserDataDir));
    await fs.mkdir(userDataDir, { recursive: true });

    const args = [
      `--remote-debugging-port=${this.cfg.browserPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--disable-features=Translate,MediaRouter',
      '--window-size=1280,900',
    ];
    if (this.cfg.browserHeadless) args.push('--headless=new');
    args.push('about:blank');

    this.logger?.info?.(`启动专用浏览器：${executable}（端口 ${this.cfg.browserPort}）`);
    const child = spawn(executable, args, { detached: true, stdio: 'ignore' });

    await new Promise((ok, fail) => {
      child.once('spawn', () => ok(undefined));
      child.once('error', (error) => fail(new Error(`启动浏览器失败：${error.message}`)));
    });
    child.unref();
  }

  /** 新建标签页：新版 Chrome 要求 PUT，老版本是 GET */
  async createTab(url, allowFallback = true) {
    const path = `/json/new?${encodeURIComponent(url)}`;
    /** @type {Record<string,unknown>|null} */
    let created = null;
    try {
      created = asRecord(await this.httpJson(path, this.timeoutMs, 'PUT'));
    } catch {
      try {
        created = asRecord(await this.httpJson(path, this.timeoutMs, 'GET'));
      } catch {
        created = null;
      }
    }

    const id = created?.id;
    if (typeof id === 'string' && id) return id;
    if (!allowFallback) throw new Error('开不了新标签页');

    const current = await this.currentTab();
    await this.navigate(current.id, url);
    return current.id;
  }

  /** 当前（第一个）页面标签 */
  async currentTab() {
    const tabs = await this.tabs();
    const first = tabs[0];
    if (first) return first;

    const id = await this.createTab('about:blank', false);
    return { id, title: '', url: 'about:blank' };
  }

  /** 指定了就用指定的，没指定就用当前标签页 */
  async resolveTab(tabId) {
    if (tabId) {
      await this.ensure();
      const tabs = await this.tabs();
      const hit = tabs.find((tab) => tab.id === tabId);
      if (!hit) throw new Error('那个标签页已经不在了，先用 tabs 看一眼');
      return hit;
    }
    await this.ensure();
    return await this.currentTab();
  }

  async pageInfo(tabId) {
    const info = await this.evaluate(tabId, '(() => ({ title: document.title, url: location.href }))()');
    return {
      tabId,
      title: String(info?.title ?? ''),
      url: String(info?.url ?? ''),
    };
  }

  /** 等页面 readyState 变成 complete；超时不算错，有些页面永远在加载 */
  async waitReady(tabId) {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate(tabId, 'document.readyState');
        if (state === 'complete') {
          await sleep(150);
          return;
        }
      } catch {
        // 跳转过程中执行上下文会被销毁，等一下再来
      }
      await sleep(200);
    }
  }

  /** 在页面里跑一段固定表达式（不接受模型输入当代码） */
  async evaluate(tabId, expression) {
    const session = await this.attach(tabId);
    const reply = await session.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: true },
      this.timeoutMs,
    );

    if (reply.exceptionDetails) {
      const detail =
        reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? '页面脚本报错';
      throw new Error(`页面脚本报错：${detail}`);
    }
    return reply.result?.value;
  }

  /** 拿/建某个标签页的 CDP 连接 */
  async attach(tabId) {
    const existing = this.sessions.get(tabId);
    if (existing && existing.alive) return existing;

    const list = await this.httpJson('/json/list');
    const raw = Array.isArray(list) ? list.find((item) => asRecord(item)?.id === tabId) : undefined;
    const wsUrl = asRecord(raw)?.webSocketDebuggerUrl;
    if (typeof wsUrl !== 'string' || !wsUrl) {
      throw new Error('这个标签页没有调试通道，可能已经关掉了');
    }

    const session = await CdpSession.open(wsUrl, this.timeoutMs);
    this.sessions.set(tabId, session);
    return session;
  }

  /** 搜索引擎结果抽取 */
  async searchHits(tabId, engine) {
    const bingExpression = `(() => Array.from(document.querySelectorAll('li.b_algo')).slice(0, 8).map((item) => {
      const link = item.querySelector('h2 a');
      const para = item.querySelector('.b_caption p, .b_caption, .b_algoSlug');
      return {
        title: link ? link.innerText.trim() : '',
        url: link ? link.href : '',
        snippet: para ? para.innerText.trim() : ''
      };
    }).filter((hit) => hit.title && hit.url))()`;

    const baiduExpression = `(() => Array.from(document.querySelectorAll('div.result, div.c-container')).slice(0, 8).map((item) => {
      const link = item.querySelector('h3 a');
      const para = item.querySelector('.c-abstract, .content-right_8Zs40, .c-span-last');
      return {
        title: link ? link.innerText.trim() : '',
        url: link ? link.href : '',
        snippet: para ? para.innerText.trim() : ''
      };
    }).filter((hit) => hit.title && hit.url))()`;

    const hits = (await this.evaluate(tabId, engine === 'baidu' ? baiduExpression : bingExpression)) ?? [];

    return hits.map((hit) => ({
      title: String(hit.title).slice(0, 200),
      url: hit.url,
      snippet: String(hit.snippet ?? '')
        .replace(/\s+/g, ' ')
        .slice(0, 300),
    }));
  }

  /** 访问 CDP 的 HTTP 接口 */
  async httpJson(path, timeoutMs, method = 'GET') {
    const response = await fetch(`${this.base}${path}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`CDP 接口 ${path} 返回 ${response.status}`);
    }
    const text = await response.text();
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

/** 探测本机浏览器（Chrome 优先，Edge 兜底） */
export function detectBrowserExecutable() {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    localAppData ? `${localAppData}\\Google\\Chrome\\Application\\chrome.exe` : '',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);

  return candidates.find((path) => existsSync(path)) ?? '';
}

/** 只认 http / https；没写协议就按 https 补 */
export function normalizeUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('要打开哪个网址？');

  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('网址格式不对');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('只打开 http / https 网址');
  }
  return parsed.toString();
}

function toTab(item) {
  const record = asRecord(item);
  if (!record) return null;
  if (record.type !== 'page') return null;
  const id = record.id;
  if (typeof id !== 'string' || !id) return null;
  return {
    id,
    title: String(record.title ?? ''),
    url: String(record.url ?? ''),
  };
}

function asRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return /** @type {Record<string,unknown>} */ (value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}