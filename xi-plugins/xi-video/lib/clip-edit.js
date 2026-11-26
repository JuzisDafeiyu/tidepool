// @ts-check
/**
 * 剪视频（Y3）：旧栈 `src/video/clip-edit.ts` 等价搬迁。
 *
 * 用 ffmpeg 做两种基础操作，全部 `-c copy`（零转码、零 token）：
 *   - `trim`   从一段素材里截取 [start, start+duration) 秒
 *   - `concat` 把多段素材（同格式）按顺序拼成一条
 *
 * 护栏照旧（16 号 §2.4）：
 *   - 参数白名单：只认这两种 operation，不做自由 ffmpeg 参数（防注入 / 非法命令）；
 *   - 单次超时 + 输出大小上限；
 *   - 只在橘子私聊可用（那条门在 index.js 的 tools.guard 里）；
 *   - 输出到独立目录，不改源素材。
 *
 * 判设计（2026-11-06）：旧实现整体合理（白名单 + 超时 + 大小上限 + 不动源文件），
 * 原样搬。唯一改动：`runner` 可注入，离线单测不用真跑 ffmpeg。
 */
import { spawn } from 'node:child_process';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * 跑一次外部命令，收集 stderr（失败原因全靠它）。
 * @param {string} bin
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<{code:number, stderr:string, timedOut:boolean}>}
 */
export function runProcess(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    /** @type {string} */
    let stderr = '';
    let done = false;
    /** @type {NodeJS.Timeout|undefined} */
    let timer;
    /**
     * @param {number} code
     * @param {boolean} timedOut
     */
    const finish = (code, timedOut) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stderr, timedOut });
    };

    /** @type {import('node:child_process').ChildProcess} */
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stderr: String(error), timedOut: false });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已经退出了 */
      }
      finish(-1, true);
    }, Math.max(1000, timeoutMs));

    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (error) => {
      stderr += String(error);
      finish(-1, false);
    });
    child.on('close', (/** @type {number|null} */ code) => finish(code ?? -1, false));
  });
}

/**
 * 当天输出子目录：`<outputDir>/YYYY-MM-DD/`
 * @param {string} outputDir
 * @param {Date} [now]
 * @returns {string}
 */
export function outputDirFor(outputDir, now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return join(outputDir, `${y}-${m}-${d}`);
}

/** concat 的 list 文件里，路径里的单引号要转义 */
function concatLine(/** @type {string} */ file) {
  return `file '${file.replace(/'/g, "'\\''")}'`;
}

/**
 * 检查输出大小，超限删掉并返回错误文案。
 * @param {string} file
 * @param {number} maxBytes
 * @returns {Promise<string|null>}
 */
async function checkSize(file, maxBytes) {
  try {
    const info = await stat(file);
    if (info.size > maxBytes) {
      await rm(file).catch(() => undefined);
      return `剪出来的文件 ${(info.size / 1024 / 1024).toFixed(1)}MB，超过上限 ${Math.round(
        maxBytes / 1024 / 1024,
      )}MB，已丢弃。`;
    }
  } catch {
    // 文件不存在 = ffmpeg 没产出，后面按失败处理
  }
  return null;
}

/**
 * @typedef {{source:string, start?:number, duration:number, outputName?:string}} TrimInput
 * @typedef {{pieces:string[], outputName?:string}} ConcatInput
 * @typedef {{ffmpegPath?:string, outputDir:string, timeoutMs:number, maxBytes:number, maxDurationSec:number, maxPieces:number, logger?:any, run?:typeof runProcess}} ClipEditorOptions
 */

/**
 * @param {ClipEditorOptions} options
 */
export function createClipEditor(options) {
  const run = options.run ?? runProcess;
  const log = options.logger ?? {};
  const bin = String(options.ffmpegPath ?? '').trim() || 'ffmpeg';
  const dayDir = () => outputDirFor(options.outputDir);
  const autoName = () => `clip-${Date.now().toString(36)}`;

  /**
   * 截取一段。成功返回「剪好了：路径」，失败返回人话。
   * @param {TrimInput} input
   * @returns {Promise<string>}
   */
  async function trim(input) {
    const source = String(input.source ?? '').trim();
    if (!source) return '没给素材。';
    const start = Math.max(0, Number(input.start) || 0);
    const duration = Number(input.duration) || 0;
    if (!(duration > 0)) return '截取要给一个大于 0 的时长（秒）。';
    if (duration > options.maxDurationSec) {
      return `一次最多截 ${options.maxDurationSec} 秒，这段要 ${Math.round(duration)} 秒，分两次截吧。`;
    }

    const dir = dayDir();
    await mkdir(dir, { recursive: true });
    const name = String(input.outputName ?? '').trim() || autoName();
    const output = join(dir, `${name}.mp4`);

    const result = await run(
      bin,
      ['-y', '-hide_banner', '-ss', String(start), '-i', source, '-t', String(duration), '-c', 'copy', output],
      options.timeoutMs,
    );

    if (result.timedOut) return '剪视频超时了，这段可能太长或机器忙，换个短点的试试。';
    if (result.code !== 0) {
      log.warn?.(`clip_edit trim 失败：${result.stderr.slice(-200)}`);
      return '没剪成（素材可能不是视频，或起止点越界）。';
    }
    const tooBig = await checkSize(output, options.maxBytes);
    if (tooBig) return tooBig;
    return `剪好了：${output}`;
  }

  /**
   * 多段按顺序拼成一条。
   * @param {ConcatInput} input
   * @returns {Promise<string>}
   */
  async function concat(input) {
    const pieces = (input.pieces ?? []).map((item) => String(item ?? '').trim()).filter(Boolean);
    if (pieces.length < 2) return '合并至少要给两段素材。';
    if (pieces.length > options.maxPieces) {
      return `一次最多合并 ${options.maxPieces} 段，这次给了 ${pieces.length} 段。`;
    }

    const dir = dayDir();
    await mkdir(dir, { recursive: true });
    const name = String(input.outputName ?? '').trim() || autoName();
    const output = join(dir, `${name}.mp4`);
    const listFile = join(dir, `.concat-${Date.now().toString(36)}.txt`);
    await writeFile(listFile, pieces.map(concatLine).join('\n'), 'utf8');

    try {
      const result = await run(
        bin,
        ['-y', '-hide_banner', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', output],
        options.timeoutMs,
      );

      if (result.timedOut) return '合并超时了，片段太多或机器忙。';
      if (result.code !== 0) {
        log.warn?.(`clip_edit concat 失败：${result.stderr.slice(-200)}`);
        return '没合成（各段格式不一致，或某段读不了）。';
      }
      const tooBig = await checkSize(output, options.maxBytes);
      if (tooBig) return tooBig;
      return `合好了：${output}`;
    } finally {
      await rm(listFile).catch(() => undefined);
    }
  }

  return { trim, concat, outputDirFor: () => dayDir(), bin };
}