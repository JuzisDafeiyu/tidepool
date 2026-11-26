// @ts-check
/**
 * fetch 封装：UA 轮换、超时、字节上限、重定向逐跳校验
 * （等价搬自 `scripts/websearch/http.ts`）
 *
 * 为什么不 `fetch(url)` 一把梭：
 *   1. 跳转的每一跳都要重新校验地址（防 302 打内网）；
 *   2. 要限制读多少字节（否则 200MB 的页面能把进程拖死）；
 *   3. 要能把编码猜错的情况救回来（老站点 gbk）。
 */
import dns from 'dns';

/** `dns.promises.lookup`（用裸 `dns` 而不是 `node:dns/promises`：老 node 14 不认那个带前缀的子路径） */
const { lookup } = dns.promises;

/** 两个桌面 Chrome UA：固定两个轮换，不引随机伪造库 */
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
];

let uaIndex = 0;

export function nextUserAgent() {
  const ua = USER_AGENTS[uaIndex % USER_AGENTS.length];
  uaIndex += 1;
  return ua;
}

/**
 * 把「数字写法的主机名」还原成点分 IPv4（18 号 3.4）。
 *
 * `new URL()` 不替我们归一：`2130706433`、`0x7f000001`、`017700000001`、`127.1`
 * 在它眼里都只是普通字符串，所以旧实现全被绕过。
 * 不是数字写法返回 null（交给后面的 DNS 解析）。
 *
 * @param {string} host
 * @returns {string|null}
 */
export function toDottedIpv4(host) {
  const parts = host.split('.');
  if (parts.length === 0 || parts.length > 4) return null;

  /** @type {number[]} */
  const numbers = [];
  for (const part of parts) {
    if (!part) return null;
    /** @type {number} */
    let value;
    if (/^0x[0-9a-f]+$/i.test(part)) value = Number.parseInt(part, 16);
    else if (/^0[0-7]+$/.test(part)) value = Number.parseInt(part, 8);
    else if (/^\d+$/.test(part)) value = Number.parseInt(part, 10);
    else return null;
    if (!Number.isFinite(value) || value < 0) return null;
    numbers.push(value);
  }

  // 简写规则（1~4 段）：最后一段吃掉剩下的字节
  const last = numbers.pop();
  const head = numbers;
  if (head.some((item) => item > 255)) return null;
  if (last === undefined) return null;

  const remainingBytes = 4 - head.length;
  if (last >= 256 ** remainingBytes) return null;

  const bytes = [...head];
  for (let index = remainingBytes - 1; index >= 0; index -= 1) {
    bytes.push((last >> (index * 8)) & 0xff);
  }
  return bytes.join('.');
}

/** 私有 / 回环 / 链路本地 / 组播 / 保留：一律不许抓 */
export function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((item) => Number.parseInt(item, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true; // 解析不了就当私有，宁可拒
  }

  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && (b === 0 || b === 2 || b === 51)) return true; // 保留 / 文档网段
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true;
  if (a === 203 && b === 0) return true;
  if (a >= 224) return true; // 组播 + 保留
  return false;
}

/** IPv6 里的内网 / 映射写法 */
export function isPrivateIpv6(raw) {
  const ip = raw.toLowerCase();
  if (ip === '::' || ip === '::1') return true;

  // v4-mapped：::ffff:127.0.0.1
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (dotted) return isPrivateIpv4(dotted[1]);

  // v4-mapped 的十六进制写法：::ffff:7f00:1
  const hexed = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (hexed) {
    const high = Number.parseInt(hexed[1], 16);
    const low = Number.parseInt(hexed[2], 16);
    return isPrivateIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }

  if (ip.startsWith('fe80')) return true; // 链路本地
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA
  if (ip.startsWith('ff')) return true; // 组播
  if (ip.startsWith('2001:db8')) return true; // 文档网段
  if (ip.startsWith('64:ff9b')) return true; // NAT64，可能映射到内网
  return false;
}

/**
 * 私有网段 / 回环 / 链路本地：一律不许抓（防 SSRF）
 *
 * 三层判据：① 主机名数字写法先归一；② IPv6 字面量（含 `::ffff:` 映射）；
 * ③ **域名真的解析一次**，按解析出的每一个 IP 判断——
 *    只做字面量判断的话，`127.0.0.1.nip.io` 这种回环域名随便绕过。
 *
 * 残留风险：解析与 fetch 自己的解析之间有极小的 TOCTOU 窗口（DNS rebinding）。
 * 当前威胁模型（她随手上网翻资料）先接受。
 *
 * @param {string} raw
 * @param {{ lookupImpl?: typeof lookup }} [options]
 * @returns {Promise<{ok:true, url: URL}|{ok:false, reason:string}>}
 */
export async function isPublicHttpUrl(raw, options = {}) {
  /** @type {URL} */
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: '这个地址不合法' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: '只能抓 http / https 的地址' };
  }

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return { ok: false, reason: '这个地址不能抓' };
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return { ok: false, reason: '这个地址不能抓（内网）' };
  }

  // ① 数字写法的 IPv4
  const literal = toDottedIpv4(host);
  if (literal) {
    return isPrivateIpv4(literal) ? { ok: false, reason: '这个地址不能抓（内网）' } : { ok: true, url };
  }

  // ② IPv6 字面量
  if (host.includes(':')) {
    return isPrivateIpv6(host) ? { ok: false, reason: '这个地址不能抓（内网）' } : { ok: true, url };
  }

  // ③ 域名：解析后逐个 IP 判
  const doLookup = options.lookupImpl ?? lookup;
  /** @type {Array<{address:string, family:number}>} */
  let addresses;
  try {
    addresses = await doLookup(host, { all: true });
  } catch {
    return { ok: false, reason: '这个地址解析不了' };
  }

  if (!addresses || addresses.length === 0) return { ok: false, reason: '这个地址解析不了' };

  for (const item of addresses) {
    const ip = item.address;
    const bad = ip.includes(':') ? isPrivateIpv6(ip) : isPrivateIpv4(ip);
    if (bad) return { ok: false, reason: '这个地址不能抓（内网）' };
  }

  return { ok: true, url };
}

/**
 * 超时信号：宿主（node 24）用 AbortSignal.timeout；老 node（14）退回 AbortController。
 * @param {number} timeoutMs
 * @returns {{ signal: AbortSignal|undefined, cleanup: () => void }}
 */
function timeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  if (typeof AbortController !== 'undefined') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return { signal: controller.signal, cleanup: () => clearTimeout(timer) };
  }
  return { signal: undefined, cleanup: () => {} };
}

/**
 * 发一个 GET 并读回文本；跳转自己跟（`redirect: 'manual'`），每一跳都回 isPublicHttpUrl 校验。
 *
 * @param {string} rawUrl
 * @param {{ timeoutMs:number, maxBytes:number, maxRedirects?:number, headers?:Record<string,string>, fetchImpl?: typeof fetch, lookupImpl?: typeof lookup }} options
 * @returns {Promise<{status:number, finalUrl:string, contentType:string, text:string, truncated:boolean}>}
 */
export async function requestText(rawUrl, options) {
  const doFetch = options.fetchImpl ?? fetch;
  const maxRedirects = options.maxRedirects ?? 3;
  let current = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const checked = await isPublicHttpUrl(current, { lookupImpl: options.lookupImpl });
    if (!checked.ok) throw new Error(/** @type {any} */ (checked).reason);

    const { signal, cleanup } = timeoutSignal(options.timeoutMs);
    /** @type {Response} */
    let response;
    try {
      response = await doFetch(checked.url, {
        redirect: 'manual',
        headers: {
          'User-Agent': nextUserAgent(),
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          ...options.headers,
        },
        ...(signal ? { signal } : {}),
      });
    } finally {
      cleanup();
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        return { status: response.status, finalUrl: current, contentType: '', text: '', truncated: false };
      }
      // 相对跳转要按当前地址解析
      current = new URL(location, checked.url).toString();
      continue;
    }

    const contentType = response.headers.get('content-type') ?? '';
    const buffer = await response.arrayBuffer();
    const truncated = buffer.byteLength > options.maxBytes;
    const bytes = truncated ? buffer.slice(0, options.maxBytes) : buffer;

    return { status: response.status, finalUrl: current, contentType, text: decodeBody(bytes, contentType), truncated };
  }

  throw new Error('跳转次数太多，放弃了');
}

/** 去掉 HTML 标签，压成一行（摘要用） */
export function stripHtml(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/** 解 HTML 实体（只处理常见几个，够用且不引依赖） */
export function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_match, code) => {
      const value = Number(code);
      return Number.isFinite(value) ? String.fromCodePoint(value) : '';
    });
}

/** 取域名做 site_name；取不到就返回空串 */
export function siteNameOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

/** 摘要压到 ≤300 字（客户端还会再截 400，这里先省 token） */
export function clipSnippet(text, max = 300) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * 解码响应体
 *
 * charset 为空时先按 UTF-8 解，出现替换符再退回 GBK：
 * 老站点（尤其百度系）大量是 gbk，直接按 utf8 解会得到一片乱码。
 */
export function decodeBody(buffer, contentType) {
  const charset = /charset=([\w-]+)/i.exec(String(contentType ?? ''))?.[1]?.toLowerCase();
  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    try {
      return new TextDecoder(charset).decode(buffer);
    } catch {
      // 不认识的编码就往下走 UTF-8
    }
  }

  const utf8 = new TextDecoder('utf-8').decode(buffer);
  if (!utf8.includes('\uFFFD')) return utf8;

  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch {
    return utf8;
  }
}