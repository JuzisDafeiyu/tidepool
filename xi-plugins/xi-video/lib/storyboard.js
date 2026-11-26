// @ts-check
/**
 * 分镜跑一次的薄封装：调 `dsh-video-storyboard` 的 `runStoryboard`，
 * 把 `sheets[i].png`（PNG Buffer）落盘、清单格式化成文本。
 *
 * 为什么不直接 `import 'dsh-video-storyboard/storyboard'`：
 * 我们的插件真实路径在仓库里（`D:\...\xi-plugins\xi-video`），而那个包只装在
 * **dsh profile** 的 node_modules 里（junction 指向仓库，Node 默认按 realpath 解析）。
 * 所以先试直连；不行就去 profile 里找包、按真实文件路径 import。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/** @type {any} */
let cachedModule = null;

/**
 * 找到并加载 `dsh-video-storyboard/storyboard`。
 * @returns {Promise<any>}
 */
export async function loadStoryboardModule() {
  if (cachedModule) return cachedModule;

  // ① 直连（profile 里跑、或包恰好也在仓库 node_modules 时走这条）
  // 用变量说明符：这个包不在仓库依赖里，静态 import 会让 tsc 报找不到模块
  const bareSpecifier = ['dsh-video-storyboard', 'storyboard'].join('/');
  try {
    cachedModule = await import(bareSpecifier);
    return cachedModule;
  } catch {
    /* 继续找 */
  }

  // ② 去 profile 里找：$DSH_PROFILE_DIR 优先，其次扫 ~/.dsh/profiles/*
  /** @type {string[]} */
  const candidates = [];
  const envProfile = String(process.env.DSH_PROFILE_DIR ?? '').trim();
  if (envProfile) candidates.push(envProfile);

  const profilesRoot = path.join(os.homedir(), '.dsh', 'profiles');
  try {
    for (const name of fs.readdirSync(profilesRoot)) {
      candidates.push(path.join(profilesRoot, name));
    }
  } catch {
    /* 没这个目录就算了 */
  }

  for (const profile of candidates) {
    const entry = path.join(profile, 'node_modules', 'dsh-video-storyboard', 'src', 'storyboard', 'index.js');
    if (!fs.existsSync(entry)) continue;
    cachedModule = await import(pathToFileURL(entry).href);
    return cachedModule;
  }

  throw new Error('找不到 dsh-video-storyboard（profile 里没装？先 pnpm add dsh-video-storyboard）');
}

/**
 * **同步**问一句「包装上了没有」，不加载它。
 *
 * 用途：注册 `video_understand` 之前先问一下。包不在就别挂工具——
 * 挂上去她每次点都得到「没看成」，等于一个假按钮（橘子 20261106 裁决 R1）。
 *
 * 判定顺序与 `loadStoryboardModule` 一致：先看能不能 resolve，再扫 profile 目录。
 * @returns {string} 入口文件绝对路径；找不到返回空串
 */
export function findStoryboardEntry() {
  const bareSpecifier = ['dsh-video-storyboard', 'storyboard'].join('/');
  try {
    const require = createRequire(import.meta.url);
    return require.resolve(bareSpecifier);
  } catch {
    /* 再去 profile 里找 */
  }

  const candidates = [];
  const envProfile = String(process.env.DSH_PROFILE_DIR ?? '').trim();
  if (envProfile) candidates.push(envProfile);
  const profilesRoot = path.join(os.homedir(), '.dsh', 'profiles');
  try {
    for (const name of fs.readdirSync(profilesRoot)) candidates.push(path.join(profilesRoot, name));
  } catch {
    /* 没这个目录就算了 */
  }

  for (const profile of candidates) {
    const entry = path.join(profile, 'node_modules', 'dsh-video-storyboard', 'src', 'storyboard', 'index.js');
    if (fs.existsSync(entry)) return entry;
  }
  return '';
}

/** 时间戳目录名：20261102-2153 */
function stampOf(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/**
 * 从第三方返回里抽「台词」——**两条路径都要认**。
 *
 * 1. 真出图（默认）：每张图 `sheets[i].cells[]`，每格有 `t_start` / `t_end` / `text`；
 * 2. 只出文字（`textOnly`）：顶层 `cells[]`（pipeline 的 textOnly 分支）。
 *
 * 为什么折重复：一句话横跨相邻两格时，`alignCells` 会把同一段分给两格。
 *
 * @param {any} result
 * @returns {{text: string, cells: {t_start:number, t_end:number, text:string}[]}}
 */
export function extractTranscript(result) {
  const sheetCells = Array.isArray(result?.sheets)
    ? result.sheets.flatMap((/** @type {any} */ sheet) => (Array.isArray(sheet?.cells) ? sheet.cells : []))
    : [];
  const raw = sheetCells.length > 0 ? sheetCells : Array.isArray(result?.cells) ? result.cells : [];

  /** @type {string[]} */
  const lines = [];
  let last = '';
  /** @type {{t_start:number, t_end:number, text:string}[]} */
  const cells = [];
  for (const cell of raw) {
    const text = String(cell?.text ?? '').trim();
    if (!text) continue;
    if (text !== last) lines.push(text);
    last = text;
    cells.push({
      t_start: Number(cell?.t_start ?? 0) || 0,
      t_end: Number(cell?.t_end ?? 0) || 0,
      text,
    });
  }
  return { text: lines.join(' '), cells };
}

/**
 * 跑一次分镜，图片与清单落到 `outDir`。
 *
 * @param {{
 *   input: string,
 *   from?: number,
 *   to?: number,
 *   strategy?: string,
 *   maxSheets?: number,
 *   maxFrames?: number,
 *   outDir: string,
 *   logger?: {info?:Function, warn?:Function, debug?:Function},
 *   onProgress?: (p: any) => void,
 * }} options
 * @returns {Promise<{ok: boolean, files: string[], manifest: string, plan?: any, info?: any, title?: string, transcriptText?: string,
 *   transcript?: {source:string, model:string, segments:number, chars:number}|null,
 *   window?: {from:number, to:number}, textCells?: {t_start:number, t_end:number, text:string}[],
 *   duration?: number, seconds: number, error?: string}>}
 */
export async function runStoryboardOnce(options) {
  const started = Date.now();
  const logger = options.logger ?? {};
  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  let mod;
  try {
    mod = await loadStoryboardModule();
  } catch (error) {
    return {
      ok: false,
      files: [],
      manifest: '',
      seconds: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const { runStoryboard, formatManifest } = mod;
  if (typeof runStoryboard !== 'function') {
    return { ok: false, files: [], manifest: '', seconds: 0, error: '这个版本没有 runStoryboard' };
  }

  /** @type {any} */
  let result;
  try {
    result = await runStoryboard({
      input: options.input,
      ...(Number.isFinite(options.from) ? { from: Number(options.from) } : {}),
      ...(Number.isFinite(options.to) ? { to: Number(options.to) } : {}),
      ...(options.strategy ? { strategy: String(options.strategy) } : {}),
      ...(Number.isFinite(options.maxSheets) && Number(options.maxSheets) > 0
        ? { maxSheets: Number(options.maxSheets) }
        : {}),
      ...(Number.isFinite(options.maxFrames) && Number(options.maxFrames) > 0
        ? { maxFrames: Number(options.maxFrames) }
        : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
  } catch (error) {
    return {
      ok: false,
      files: [],
      manifest: '',
      seconds: Math.round((Date.now() - started) / 1000),
      error: error instanceof Error ? error.message : String(error),
    };
  }

  /** @type {string[]} */
  const files = [];
  const base = stampOf();
  const sheets = Array.isArray(result?.sheets) ? result.sheets : [];

  for (const sheet of sheets) {
    const index = Number(sheet?.sheet ?? files.length + 1);
    const file = path.join(outDir, `${base}-sheet${index}.png`);
    const buffer = sheet?.png;
    if (!buffer || !buffer.length) continue;
    try {
      fs.writeFileSync(file, buffer);
      files.push(file);
    } catch (error) {
      logger.warn?.(`分镜图落盘失败：${String(error)}`);
    }
  }

  /** @type {string} */
  let manifest = '';
  try {
    manifest = typeof formatManifest === 'function' ? String(formatManifest(result)) : '';
  } catch (error) {
    logger.warn?.(`清单格式化失败：${String(error)}`);
  }

  if (manifest) {
    try {
      const file = path.join(outDir, `${base}-manifest.txt`);
      fs.writeFileSync(file, manifest, 'utf8');
      files.push(file);
    } catch (error) {
      logger.warn?.(`清单落盘失败：${String(error)}`);
    }
  }

  /*
   * 台词：那个包在 `result.transcript.segments` 里只给**段数**（不是数组）。
   * 完整台词在**每一张图的格子里**（`sheets[].cells[].text`）；只有 `textOnly` 模式
   * 才把格子平铺到顶层 `cells`。20261109 只读了顶层——真正出图那条路上
   * `result.cells` 永远是 undefined，所以 `transcriptText` 还是空的。
   */
  const { text: transcriptText, cells: textCells } = extractTranscript(result);

  return {
    ok: true,
    files,
    manifest,
    plan: result?.plan,
    info: result?.info,
    // 摘要要用的素材：标题（URL 模式才有）、转写正文、时长
    title: String(result?.source?.title ?? ''),
    transcriptText,
    // 「这些字从哪来」的元数据，由 transcript-note.js 翻成人话
    transcript: result?.transcript
      ? {
          source: String(result.transcript.source ?? ''),
          model: String(result.transcript.model ?? ''),
          segments: Number(result.transcript.segments ?? 0) || 0,
          chars: Number(result.transcript.chars ?? 0) || 0,
        }
      : null,
    window: {
      from: Number(result?.window?.from ?? 0) || 0,
      to: Number(result?.window?.to ?? 0) || 0,
    },
    textCells,
    duration: Number(result?.info?.duration ?? 0) || 0,
    seconds: Math.max(1, Math.round((Date.now() - started) / 1000)),
  };
}