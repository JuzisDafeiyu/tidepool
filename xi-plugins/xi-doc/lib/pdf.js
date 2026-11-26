// @ts-check
/**
 * `pdf_read` 的脑子：读**他当场给的任意一份本地 PDF**。
 *
 * 和 `lib/read.js`（`doc_read`）的分工：
 *   - `doc_read`：文件必须先放进 `data/inbox` 或白名单目录——那是「他预先交给她的资料」；
 *   - 这里：聊天里他直接把路径甩过来，路径本身就是许可，不再要求白名单。
 *     仍然只读、不写他的目录、不执行（PDF 不跑 JS）、有大小 / 页数 / 频率上限。
 *
 * 抽文字层和渲染图页都由 `bin/pdf-read.py`（pymupdf）做：
 * 同一份文件「有没有文字层」必须由同一个引擎判断，否则会自相矛盾。
 * 扫描件 / 整页图 → 渲染成 PNG，返回图片路径，她自己看图。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SCRIPT = fileURLToPath(new URL('../bin/pdf-read.py', import.meta.url));

/**
 * @typedef {{
 *   maxMb: number, pages: number, maxChars: number,
 *   renderMax?: number, dpi?: number, python?: string,
 *   pythonLibs?: string, tmpRoot?: string,
 * }} PdfOptions
 * @typedef {{ path: string, pages?: string, maxChars?: number }} PdfInput
 * @typedef {{ num: number, chars: number, text: string }} PdfPage
 */

/**
 * 找一个能跑的 Python（dsh 自带的优先，`python` 走 PATH 兜底）。
 * @param {string} [configured]
 * @returns {string[]}
 */
function pythonCandidates(configured) {
  /** @type {string[]} */
  const list = [];
  if (configured) list.push(configured);
  if (process.env.XI_PDF_PYTHON) list.push(process.env.XI_PDF_PYTHON);
  if (process.env.XI_PYTHON) list.push(process.env.XI_PYTHON);
  const home = os.homedir();
  list.push(path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'));
  list.push(path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'));
  list.push('python');
  list.push('python3');

  /** @type {string[]} */
  const out = [];
  for (const item of list) {
    if (!item) continue;
    if (path.isAbsolute(item) && !existsSync(item)) continue;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/**
 * 跑一次 `pdf-read.py`。
 * @param {string} pdfPath
 * @param {{ pages?: string, defaultPages: number, dpi: number, maxImages: number, outDir: string,
 *   python?: string, pythonLibs?: string }} options
 * @returns {Promise<{ ok: boolean, reason?: string, data?: any, python?: string }>}
 */
async function runPdfScript(pdfPath, options) {
  const args = [
    SCRIPT,
    pdfPath,
    ...(options.pages ? ['--pages', String(options.pages)] : []),
    '--default-pages',
    String(Math.max(1, options.defaultPages)),
    '--dpi',
    String(Math.max(60, Math.min(300, options.dpi))),
    '--max-images',
    String(Math.max(0, options.maxImages)),
    '--out',
    options.outDir,
    ...(options.pythonLibs ? ['--libs', options.pythonLibs] : []),
  ];

  /** @type {string} */
  let lastReason = '找不到 Python（读 PDF 用的渲染器没起来）';
  for (const python of pythonCandidates(options.python)) {
    try {
      const { stdout } = await execFileAsync(python, args, {
        timeout: 120_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      });
      const line = String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
      const parsed = JSON.parse(line);
      if (parsed?.ok === true) return { ok: true, data: parsed, python };
      const reason = String(parsed?.error ?? 'render failed');
      // 缺库 / 文件打不开 / 加密：换解释器也一样，直接给结论
      return { ok: false, reason };
    } catch (error) {
      // 脚本非零退出时 stdout 里可能已经有结论（比如加密 / 打不开），别把它当崩溃
      const stdout = /** @type {any} */ (error)?.stdout;
      if (stdout) {
        const line = String(stdout).trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
        try {
          const parsed = JSON.parse(line);
          if (parsed?.ok === true) return { ok: true, data: parsed, python };
          if (parsed?.error) return { ok: false, reason: String(parsed.error) };
        } catch {
          /* 不是 JSON：多半这个解释器就不行，换下一个 */
        }
      }
      lastReason = error instanceof Error ? error.message : String(error);
    }
  }
  return { ok: false, reason: lastReason };
}

/**
 * 截断并说明还有多少没读。
 * @param {string} text
 * @param {number} maxChars
 * @param {string} [note]
 */
function clip(text, maxChars, note) {
  const limit = Math.max(500, maxChars);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n（已截断到前 ${limit} 字${note ? `，${note}` : ''}）`;
}

/**
 * 把脚本的 JSON 拼成**给人看的那段话**。
 * @param {string} name
 * @param {any} data
 * @param {number} maxChars
 * @returns {string}
 */
function formatResult(name, data, maxChars) {
  const total = Number(data.total ?? 0);
  /** @type {PdfPage[]} */
  const pages = Array.isArray(data.pages) ? data.pages : [];
  /** @type {number[]} */
  const imagePages = Array.isArray(data.image_pages) ? data.image_pages.map(Number) : [];
  /** @type {Array<{ page: number, png: string }>} */
  const images = Array.isArray(data.images) ? data.images : [];
  const omitted = Number(data.omitted_images ?? 0);
  const readCount = Number(data.requested_count ?? 0);
  const first = Number(data.requested ?? 0);
  const last = Number(data.requested_last ?? 0);

  if (total === 0) return `【${name}】里一页都没有，像是空文件。`;

  const span = readCount === 1 ? `第 ${first} 页` : `第 ${first}~${last} 页`;
  /** @type {string[]} */
  const lines = [];

  if (pages.length === 0 && images.length === 0) {
    // 选中的页全是图，而且一张都没转出来
    if (imagePages.length > 0) {
      return `【${name}】共 ${total} 页，${span}是图片扫描件，读不出字（这台机器上没装转图的组件）。可以截图发我，我看图。`;
    }
    return `【${name}】共 ${total} 页，${span}是空的（没有正文）。`;
  }

  lines.push(`【${name}】共 ${total} 页，读了${span}：`);

  if (pages.length > 0) {
    const body = pages.map((page) => `—— 第 ${page.num} 页 ——\n${page.text.trim()}`).join('\n\n');
    const rest = total > readCount ? `还有 ${total - readCount} 页没读，可以说「读第 ${last + 1} 页起」` : '';
    lines.push(clip(body, maxChars, rest));
  }

  if (images.length > 0) {
    const where = images.length === 1 ? `第 ${images[0].page} 页` : `第 ${images.map((item) => item.page).join('、')} 页`;
    lines.push('');
    lines.push(`${where}没有文字层（图 / 扫描），我转成图片了：`);
    for (const item of images) lines.push(`  ${item.png}`);
    lines.push('（要看哪一页就说一声，我看着图跟你讲。）');
    if (omitted > 0) lines.push(`还有 ${omitted} 页图没转（一次最多这么几张），说一声我接着转。`);
  } else if (imagePages.length > 0) {
    lines.push('');
    lines.push(`第 ${imagePages.join('、')} 页没有文字层，图也没转出来。可以截图发我，我看图。`);
  }

  return lines.filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n');
}

/**
 * 读一份他给的 PDF，返回**给人看的那段话**。
 *
 * 失败一律中性文本：不抛异常、不编内容。
 *
 * @param {PdfInput} input
 * @param {PdfOptions} options
 * @returns {Promise<string>}
 */
export async function readGivenPdf(input, options) {
  const raw = String(input?.path ?? '')
    .trim()
    .replace(/^["'“”]|["'“”]$/g, '');
  if (!raw) return '要说清读哪一份：把 PDF 的完整路径发给我就行。';

  const target = path.resolve(raw);
  const name = path.basename(target);
  const info = await stat(target).catch(() => null);
  if (!info) return `没找到：${raw}（路径再对一下？）`;
  if (!info.isFile()) return `${raw} 不是文件，我读不了。`;
  if (path.extname(target).toLowerCase() !== '.pdf') {
    return `${name} 不是 PDF（${path.extname(target) || '没有扩展名'}）。pdf_read 只读 PDF。`;
  }

  const maxBytes = Math.max(1, options.maxMb) * 1024 * 1024;
  if (info.size > maxBytes) {
    const mb = (info.size / 1024 / 1024).toFixed(1);
    return `这份太大了（${mb}MB，我这边上限 ${options.maxMb}MB）。先拆一下，或者只给我要读的几页。`;
  }

  const hash = createHash('sha1').update(target).digest('hex').slice(0, 6);
  const outDir = path.join(
    options.tmpRoot ?? path.join(os.tmpdir(), 'xi-pdf'),
    `${path.basename(name, '.pdf')}-${hash}`,
  );

  const run = await runPdfScript(target, {
    pages: input.pages,
    defaultPages: Math.max(1, Number(options.pages)),
    dpi: Math.max(60, Math.min(300, Number(options.dpi ?? 140))),
    maxImages: Math.max(0, Number(options.renderMax ?? 8)),
    outDir,
    python: options.python,
    pythonLibs: options.pythonLibs,
  });

  if (!run.ok) {
    const reason = String(run.reason ?? '');
    if (reason === 'missing pymupdf') {
      return '这台机器上没装读 PDF 的组件（pymupdf），我现在读不了 PDF。要装的话我告诉你装哪。';
    }
    if (reason === 'password') return '这份加密了，打不开。';
    if (reason === 'cannot open') return `这份 PDF 读不出来（可能坏了，也可能不是 PDF）。可以截图发我，我看图。`;
    return `读这份 PDF 的时候没跑起来：${reason.slice(0, 120)}`;
  }

  return formatResult(name, run.data ?? {}, Math.max(500, input.maxChars ?? options.maxChars));
}