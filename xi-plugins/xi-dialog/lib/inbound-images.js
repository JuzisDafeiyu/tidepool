// @ts-check
/**
 * 入站图片（QQ 发来的图）→ 宿主附件 → 这一轮能"看见"
 *
 * 旧栈 `src/core/image.ts` 是**自己下载 + sharp 重编码 + base64 直接塞模型**；
 * 新栈不用重造这套：宿主的 `attachments.saveImage({data, mediaType})` 本身就是
 * 「校验媒体类型 / 限尺寸 / 压缩 / 落成可引用附件」，返回的引用就是消息里的
 * `{ type: 'image', attachment }` 块（dsh-attachment 的 durable block 形状）。
 *
 * 所以这里只做三件事，都能离线验：
 *   1. 从 OneBot 消息段里挑出图片地址（`url` 优先，其次 `file`，也认 data: URI）；
 *   2. 下载 + 按文件头判断真实类型（协议端给的 Content-Type 不可信）；
 *   3. 交给 `attachments.saveImage`，失败就跳过这张（**不能因为一张图炸掉整轮**）。
 */

/** 模型 / 宿主认的类型（dsh-attachment 的 admission 就这四种） */
const ALLOWED = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

/** 文件头嗅探：只认这四种，其余返回空串 */
export function sniffImageMime(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer ?? []);
  if (bytes.length < 12) return '';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  // GIF: "GIF87a" / "GIF89a"
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  // WebP: "RIFF"...."WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return '';
}

/**
 * 从消息段里挑图片地址（保持原顺序，去重）。
 * @param {any[]} segments
 * @returns {string[]}
 */
export function imageFetchesIn(segments) {
  const out = [];
  for (const segment of Array.isArray(segments) ? segments : []) {
    if (String(segment?.type ?? '') !== 'image') continue;
    const data = segment?.data ?? {};
    const address = String(data.url ?? '').trim() || String(data.file ?? '').trim();
    if (!address) continue;
    if (!/^(https?:\/\/|data:image\/)/i.test(address)) continue;
    if (!out.includes(address)) out.push(address);
  }
  return out;
}

/** data: URI → 字节 */
function bytesOfDataUri(address) {
  const matched = /^data:([^;,]+)?;base64,(.*)$/is.exec(address);
  if (!matched) return null;
  try {
    return new Uint8Array(Buffer.from(matched[2].replace(/\s+/g, ''), 'base64'));
  } catch {
    return null;
  }
}

/**
 * 下载一张图并交给附件服务。
 *
 * @param {string} address
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   attachments?: {
 *     saveImage?: (input: { data: Uint8Array, mediaType: string, name?: string }) => Promise<any>,
 *     readImage?: (ref: any, signal?: any) => Promise<any>,
 *   } | null,
 *   maxBytes?: number,
 *   timeoutMs?: number,
 *   logger?: { warn?: (msg: string) => void, debug?: (msg: string) => void },
 *   name?: string,
 *   inboxDir?: string,
 * }} options
 * @returns {Promise<{ ok: boolean, ref?: any, path?: string, mediaType?: string, bytes?: number, reason?: string }>}
 */
export async function admissionOne(address, options = {}) {
  const log = options.logger ?? {};
  const maxBytes = Math.max(1, Number(options.maxBytes) || 10 * 1024 * 1024);
  const timeoutMs = Math.max(500, Number(options.timeoutMs) || 8000);
  const fetchImpl = options.fetchImpl ?? fetch;

  let bytes = null;
  if (address.startsWith('data:image/')) {
    bytes = bytesOfDataUri(address);
    if (!bytes) return { ok: false, reason: 'data URI 解不开' };
  } else {
    try {
      const response = await fetchImpl(address, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
          Referer: 'https://im.qq.com/',
        },
      });
      if (!response.ok) return { ok: false, reason: `下载失败 HTTP ${response.status}` };
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (buffer.length > maxBytes) return { ok: false, reason: `太大（${Math.round(buffer.length / 1024)}KB）` };
      bytes = buffer;
    } catch (error) {
      return { ok: false, reason: `下载失败：${String(error?.message ?? error)}` };
    }
  }
  if (bytes.length === 0) return { ok: false, reason: '空文件' };
  if (bytes.length > maxBytes) return { ok: false, reason: `太大（${Math.round(bytes.length / 1024)}KB）` };

  const mediaType = sniffImageMime(bytes);
  if (!ALLOWED.has(mediaType)) return { ok: false, reason: '不是 png/jpeg/webp/gif（按文件头判断）' };

  const saveImage = options.attachments?.saveImage;
  if (typeof saveImage !== 'function') return { ok: false, reason: '宿主没有附件服务（看不见图）' };

  try {
    const ref = await saveImage.call(options.attachments, { data: bytes, mediaType, ...(options.name ? { name: options.name } : {}) });
    if (!ref) return { ok: false, reason: '附件服务没给引用' };

    /*
     * 降级：宿主附件服务没有 `readImage`（换过 provider）时，改图拿不回字节，
     * 就在**白名单目录**里另存一份（jobs 只认 uploadsDir 底下的路径）。
     * 有这个接口就完全不落盘——单一副本，保留期交给宿主。
     */
    let localPath = '';
    if (typeof options.attachments.readImage !== 'function' && options.inboxDir) {
      try {
        await mkdir(options.inboxDir, { recursive: true });
        const ext = mediaType === 'image/jpeg' ? '.jpg' : `.${mediaType.split('/')[1] ?? 'png'}`;
        localPath = join(options.inboxDir, `qq-${randomUUID().slice(0, 8)}${ext}`);
        await writeFile(localPath, bytes);
      } catch (error) {
        log.warn?.(`降级另存失败（改图这次用不了这张图）：${String(error)}`);
        localPath = '';
      }
    }

    return { ok: true, ref, mediaType, bytes: bytes.length, ...(localPath ? { path: localPath } : {}) };
  } catch (error) {
    // 宿主拒绝（超限 / 类型 / 存储故障）都不影响这一轮：跳过这张图
    log.warn?.(`图片没送进附件（跳过这张）：${String(error?.message ?? error)}`);
    return { ok: false, reason: `附件服务拒了：${String(error?.message ?? error)}` };
  }
}

/**
 * 一条消息里的图片全部过一遍。
 *
 * @param {any[]} segments
 * @param {Parameters<typeof admissionOne>[1] & { maxCount?: number }} options
 * @returns {Promise<{ refs: any[], paths: string[], notes: string[] }>}
 */
export async function admitInboundImages(segments, options = {}) {
  const addresses = imageFetchesIn(segments);
  if (addresses.length === 0) return { refs: [], paths: [], notes: [] };
  const maxCount = Math.max(1, Math.min(8, Number(options.maxCount) || 4));
  const refs = [];
  const paths = [];
  const notes = [];
  for (const address of addresses.slice(0, maxCount)) {
    const done = await admissionOne(address, options);
    if (done.ok) {
      refs.push(done.ref);
      if (done.path) paths.push(done.path);
    } else {
      notes.push(done.reason ?? '没成');
      options.logger?.debug?.(`跳过一张图：${done.reason}`);
    }
  }
  return { refs, paths, notes };
}