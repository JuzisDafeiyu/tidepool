// @ts-check
/**
 * 文档读取（等价搬自旧栈 `src/doc/read.ts`，35 号）
 *
 * 她能看图、能看视频、能读代码，但「文件」这个东西得能看见。
 *
 * 一期口径：
 *   - 只读 `data/inbox/` 与白名单目录内的绝对路径；**不接 OneBot `file` 段**；
 *   - 只支持 `.pdf` / `.docx` / 纯文本（`.txt .md .csv .json`…）；`.doc` / `.xlsx` / `.epub` 明确说不支持；
 *   - 扫描件（无文字层）如实说「读不出字，截图给我」——**不编内容**；
 *   - 全程不落盘、不执行（PDF 不跑 JS，docx 不走宏）。
 *
 * 依赖破例：`pdf-parse` + `mammoth`，都是纯 JS、无原生编译；两者都**动态 import**——
 * 纯文本路径不该为了一次读 md 把 pdfjs 拉进内存。
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, resolve, sep } from 'node:path';

/** 纯文本：直接读、不解析 */
const PLAIN_EXT = new Set(['.txt', '.md', '.csv', '.json', '.log', '.yml', '.yaml']);
/** 每页分隔线（模型才说得清「第几页写的」） */
/** @param {number} num */
function PAGE_MARK(num) {
  return `—— 第 ${num} 页 ——`;
}

/**
 * 解析 `pages` 参数（**纯函数，自检直接测**）。
 *
 * 支持 `1-5` / `3` / `1,4,9` / `2-4,7`；非法值 / 全越界 → 退回「前 defaultPages 页」。
 * 返回升序去重的 1-based 页码。
 *
 * @param {string|undefined} spec
 * @param {number} totalPages
 * @param {number} defaultPages
 * @returns {number[]}
 */
export function parsePageRange(spec, totalPages, defaultPages) {
  const total = Math.max(0, Math.floor(totalPages));
  const fallback = () => {
    const count = Math.min(Math.max(1, defaultPages), total);
    return Array.from({ length: count }, (_, index) => index + 1);
  };
  if (!spec || !spec.trim() || total === 0) return fallback();

  /** @type {Set<number>} */
  const picked = new Set();
  for (const raw of spec.split(',')) {
    const part = raw.trim();
    if (!part) continue;

    const range = /^(\d+)\s*[-~～]\s*(\d+)$/.exec(part);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
      for (let page = Math.min(start, end); page <= Math.max(start, end); page += 1) {
        if (page >= 1 && page <= total) picked.add(page);
      }
      continue;
    }

    const single = Number(part);
    if (Number.isInteger(single) && single >= 1 && single <= total) picked.add(single);
  }

  if (picked.size === 0) return fallback();
  return [...picked].sort((a, b) => a - b);
}

/** 目标是否在白名单目录内（大小写归一，兼容 Windows） */
export function isInside(target, base) {
  const t = String(target).toLowerCase();
  const b = String(base).toLowerCase().replace(/[\\/]+$/, '');
  return t === b || t.startsWith(b + sep) || t.startsWith(`${b}/`);
}

/** 把一段文字按 `maxChars` 截断，并说明还有多少没读 */
function clipText(text, maxChars, note) {
  const limit = Math.max(200, maxChars);
  if (text.length <= limit) return { text, truncated: false };
  return {
    text: `${text.slice(0, limit)}\n（已截断到前 ${limit} 字${note ? `，${note}` : ''}）`,
    truncated: true,
  };
}

/**
 * @typedef {{ inboxDir:string, extraDirs:string[], maxMb:number, pages:number, maxChars:number }} DocOptions
 * @typedef {{ path:string, pages?:string, maxChars?:number }} DocReadInput
 */

/**
 * 读一份文档，返回**给人看的那段话**（不是结构化数据）。
 *
 * 失败一律给中性文本：不抛异常、不编内容、不猜密码。
 *
 * @param {DocReadInput} input
 * @param {DocOptions} options
 * @returns {Promise<string>}
 */
export async function readDocument(input, options) {
  const rawPath = String(input?.path ?? '').trim();
  if (!rawPath) return '要说清读哪一份（把文件放进 data/inbox，或者给我完整路径）。';

  const inbox = resolve(options.inboxDir);
  /*
   * 比较要用「真实路径」对「真实路径」：Windows 上异步 realpath 会把 8.3 短名
   * （`ADMINI~1`）展开成长名，拿它跟没展开的目录比就会把正常文件判成「越界」。
   * 目录取不到真实路径（不存在）时退回 resolve 结果。
   */
  const inboxReal = (await realpath(inbox).catch(() => '')) || inbox;
  /** @type {string[]} */
  const extraReal = [];
  for (const dir of options.extraDirs) {
    const abs = resolve(dir);
    extraReal.push((await realpath(abs).catch(() => '')) || abs);
  }

  /** @type {string} */
  let target;
  /** @type {string} */
  let real;

  if (isAbsolute(rawPath)) {
    const resolved = resolve(rawPath);
    real = (await realpath(resolved).catch(() => '')) || '';
    if (!real) return `没找到：${rawPath}`;
    // 绝对路径必须命中白名单（且要判断真实路径，防软链逃逸）
    if (!extraReal.some((dir) => isInside(real, dir))) {
      return `这个路径不给我读（只允许 ${options.inboxDir} 和白名单目录）：${rawPath}`;
    }
    target = real;
  } else {
    target = resolve(inbox, rawPath);
    // 相对路径不许跑出 inbox（`../` 越界）
    if (!isInside(target, inbox)) return `这个路径不给我读：${rawPath}`;
    real = (await realpath(target).catch(() => '')) || '';
    if (!real) return `没找到：${rawPath}（文件要放进 ${options.inboxDir}）`;
    if (!isInside(real, inboxReal)) return `这个路径不给我读（软链指到了外面）：${rawPath}`;
    target = real;
  }

  const info = await stat(target).catch(() => null);
  if (!info || !info.isFile()) return `没找到：${rawPath}`;

  const maxBytes = Math.max(1, options.maxMb) * 1024 * 1024;
  if (info.size > maxBytes) {
    return `这份太大了（${(info.size / 1024 / 1024).toFixed(1)}MB，上限 ${options.maxMb}MB），先拆一下或截几页给我。`;
  }

  const ext = extname(target).toLowerCase();
  const name = target.split(sep).pop() || rawPath;
  const maxChars = Math.max(500, input.maxChars ?? options.maxChars);

  // ---- 纯文本：直接读 ----
  if (PLAIN_EXT.has(ext)) {
    const text = await readFile(target, 'utf8').catch(() => null);
    if (text === null) return `读不了这份（可能是二进制或者编码不对）：${name}`;
    if (!text.trim()) return `这份是空的：${name}`;
    const clipped = clipText(text, maxChars);
    const head = `【${name}】纯文本，共 ${text.length} 字${clipped.truncated ? '，已截断' : ''}：`;
    return `${head}\n${clipped.text}`;
  }

  // ---- PDF ----
  if (ext === '.pdf') {
    const buffer = await readFile(target);
    /** @type {Array<{num:number, text:string}>} */
    let pages;
    try {
      // 动态 import：读 md 不该把 pdfjs 拉进内存
      const pdfMod = await import('pdf-parse');
      const PDFParse = /** @type {any} */ (pdfMod).PDFParse;
      const parser = new PDFParse({ data: new Uint8Array(buffer) });
      try {
        const result = await parser.getText();
        pages = result.pages.map((/** @type {any} */ page) => ({ num: page.num, text: page.text ?? '' }));
      } finally {
        await parser.destroy?.().catch(() => undefined);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/password|encrypt/i.test(message)) return `这份加密了，打不开。`;
      return `这份 PDF 读不出来（${message}）。可以截图发我，我看图。`;
    }

    const total = pages.length;
    const wanted = parsePageRange(input.pages, total, options.pages);
    const picked = pages.filter((page) => wanted.includes(page.num));

    // 扫描件：整份都没有文字层
    const allEmpty = pages.every((page) => page.text.replace(/\s/g, '').length === 0);
    if (allEmpty) return `【${name}】是图片扫描件，读不出字（可以截图发我，我看图）。`;

    const rendered = picked
      .filter((page) => page.text.trim())
      .map((page) => `${PAGE_MARK(page.num)}\n${page.text.trim()}`)
      .join('\n\n');

    if (!rendered.trim()) {
      return `【${name}】第 ${wanted[0] ?? 1}~${wanted[wanted.length - 1] ?? 1} 页没有文字（可能是空白页或图）。换几页试试。`;
    }

    const clipped = clipText(
      rendered,
      maxChars,
      `还有 ${Math.max(0, total - picked.length)} 页没读，可以说「读第 ${(picked[picked.length - 1]?.num ?? 0) + 1} 页起」`,
    );
    const span = picked.length === 1 ? `第 ${picked[0].num} 页` : `第 ${picked[0].num}~${picked[picked.length - 1]?.num} 页`;
    return `【${name}】共 ${total} 页，读了${span}：\n${clipped.text}`;
  }

  // ---- docx ----
  if (ext === '.docx') {
    const buffer = await readFile(target);
    /** @type {string} */
    let text;
    try {
      const mammothMod = await import('mammoth');
      const mammoth = /** @type {any} */ (mammothMod).default ?? mammothMod;
      const result = await mammoth.extractRawText({ buffer });
      text = result.value ?? '';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `这份 docx 读不出来（${message}）。`;
    }

    if (!text.trim()) return `【${name}】里没读到文字（可能是纯图片的文档）。`;
    const clipped = clipText(text, maxChars);
    return `【${name}】docx，共 ${text.length} 字${clipped.truncated ? '，已截断' : ''}：\n${clipped.text}`;
  }

  // ---- 明确不支持 ----
  if (ext === '.doc') return `旧版 .doc 读不了，另存成 .docx 或 PDF 再给我。`;
  if (ext === '.xlsx' || ext === '.xls') return `表格（${ext}）读不了，另存成 CSV 再给我。`;
  if (ext === '.epub') return `电子书（.epub）读不了。`;

  return `这个格式（${ext || '无扩展名'}）我读不了，支持 PDF / docx / txt / md / csv / json。`;
}