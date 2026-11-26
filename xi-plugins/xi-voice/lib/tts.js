// @ts-check
/**
 * 语音回复（她 → 你）：等价搬自旧栈 `src/voice/index.ts`（20261106 补迁）
 *
 * 链路：文本 → 口语化清洗 → 本地 GPT-SoVITS 合成 → ffmpeg 转 mp3 → 协议端发 record 段。
 *
 * 几条硬规矩（原样保留）：
 *   - 全本地合成，不上传任何在线服务；
 *   - 音色固定：参考音频 + 固定参数，不做随机化；
 *   - 念不出来的内容（超长、代码、列表、链接）一律转文字，不硬念；
 *   - 任何一步失败都返回失败原因，由调用方降级成文字，绝不沉默；
 *   - TTS 连不上时主动喊一声（`onDown`），只在翻转时报一次。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * POST 一个 JSON、收二进制回来（用 node:http，不用 fetch）。
 *
 * 为什么不用 fetch（20261126 实测）：宿主进程里的 `fetch('http://127.0.0.1:9882/tts')`
 * 一律 `fetch failed`（换成 `localhost` 也一样），而同一个地址用 `http.request`
 * 或命令行 curl 都通 —— 是宿主环境（代理 / undici）那一层的问题，不是服务没起。
 * 语音这条路不能靠猜，改用最底层的 http 模块，行为确定。
 */
function postJsonForBuffer(urlStr, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch (error) {
      reject(new Error(`地址不对：${urlStr}（${String(error)}）`));
      return;
    }
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path: `${url.pathname}${url.search ?? ''}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const code = Number(res.statusCode ?? 0);
          if (code < 200 || code >= 300) {
            reject(new Error(`CosyVoice 返回 ${code} ${buf.toString('utf8').slice(0, 120)}`.trim()));
            return;
          }
          if (!buf.length) {
            reject(new Error('CosyVoice 返回空音频'));
            return;
          }
          resolve(buf);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`CosyVoice 超时（${Math.round(timeoutMs / 1000)} 秒）`)));
    req.on('error', reject);
    req.end(body);
  });
}

/** 代码块：念出来没法听，直接转文字 */
const CODE_BLOCK = /```[\s\S]*?```/;

/** 列表 / 有序条目：一条回复里出现就改成文字 */
const LIST_LINE = /(^|\n)\s*(?:[-*•]|\d+[.、)])\s+/;

/** 网址和长串数字念出来会听错 */
const URL_LIKE = /https?:\/\/|www\./i;

/** 表情符号（含变体选择符与零宽连接符） */
const EMOJI = /[\u{1f000}-\u{1faff}\u{2600}-\u{27bf}\u{fe0f}\u{200d}]/gu;

/** 连着三个以上的特殊符号，多半是分隔线 / 装饰 */
const DECORATION = /([*~_=\-—]{2,}|[。！？!?，,、；;：:]{2,})/g;

/**
 * 把回复改写成适合念出来的口语文本
 * 原则：只做减法，不替她改语气，不加播报腔。
 * @param {string} raw
 */
export function toSpokenText(raw) {
  return String(raw ?? '')
    .replace(CODE_BLOCK, ' ')
    // Markdown 链接保留文字，去掉网址
    .replace(/\[([^\]]*)\]\((?:[^)]*)\)/g, '$1')
    .replace(URL_LIKE, ' ')
    // 标题 / 引用 / 列表符号
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*(?:[-*•]|\d+[.、)])\s+/gm, '')
    // 强调符号、行内代码反引号
    .replace(/[*_`~]/g, '')
    .replace(EMOJI, '')
    .replace(DECORATION, (match) => (match.includes('！') || match.includes('!') ? '！' : '，'))
    // 换行当作停顿，避免一口气念完
    .replace(/\r\n?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * 判断这段文字能不能念
 * 超长 / 含代码 / 列表 / 链接 → 转文字，理由要能说给用户听。
 * @param {string} raw
 * @param {number} maxChars
 * @returns {{ speakable: true, spoken: string } | { speakable: false, reason: 'empty' | 'too-long' | 'unspeakable', detail: string }}
 */
export function inspectText(raw, maxChars) {
  const text = String(raw ?? '').trim();
  if (!text) return { speakable: false, reason: 'empty', detail: '没有内容' };

  if (CODE_BLOCK.test(text) || LIST_LINE.test(text)) {
    return { speakable: false, reason: 'unspeakable', detail: '这段念出来听不明白' };
  }
  if (URL_LIKE.test(text)) {
    return { speakable: false, reason: 'unspeakable', detail: '里面有链接，念不准' };
  }

  const spoken = toSpokenText(text);
  if (!spoken) return { speakable: false, reason: 'empty', detail: '没有可念的内容' };
  if (spoken.length > maxChars) {
    return { speakable: false, reason: 'too-long', detail: `太长了（${spoken.length} 字）` };
  }
  return { speakable: true, spoken };
}

export class VoiceService {
  /**
   * @param {{ config: any, logger: any, onDown?: (detail: string) => void }} options
   */
  constructor(options) {
    this.config = options.config;
    this.logger = options.logger;
    this.onDown = options.onDown ?? (() => undefined);
    /**
     * 有没有语音能力：GPT-SoVITS 看参考音频；CosyVoice 看脚本在不在
     * （20261106：本机 WSL 里的 CosyVoice3 不吃 ref_audio，音色由它包里的 references 决定）。
     */
    const engine = this.config.engine === 'cosyvoice' ? 'cosyvoice' : 'gpt-sovits';
    this.ready =
      Boolean(this.config.enabled) &&
      (engine === 'cosyvoice'
        ? Boolean(
            String(this.config.cosyvoiceUrl ?? '').trim() || String(this.config.cosyvoiceScript ?? '').trim(),
          )
        : Boolean(this.config.refAudioPath));
    /** TTS 服务当前是否连不上：只在翻转时报一次，避免每条回复都喊 */
    this.ttsDown = false;
  }

  /**
   * 对外：判断一句回复能不能念
   * @param {string} text
   * @param {number} [maxChars] 覆盖字数上限（群聊用更短的上限）
   */
  inspect(text, maxChars) {
    return inspectText(text, maxChars ?? this.config.maxChars);
  }

  /**
   * 合成语音
   * @param {string} spoken
   * @returns {Promise<{ audio: Buffer, format: 'mp3' | 'wav', spoken: string }>} 失败抛错，由调用方降级为文字
   */
  async synthesize(spoken) {
    const wav = await this.requestTts(spoken);

    // 转 mp3：体积小、协议端转码更稳；ffmpeg 缺失时退回 wav
    try {
      const mp3 = await this.transcode(wav);
      if (mp3) return { audio: mp3, format: 'mp3', spoken };
    } catch (error) {
      this.logger.warn?.(`语音转码失败，改为直接发 wav：${error instanceof Error ? error.message : error}`);
    }
    return { audio: wav, format: 'wav', spoken };
  }

  /**
   * 合成入口：走哪个引擎（20261106 新增 CosyVoice；默认还是原来的 GPT-SoVITS）
   * @param {string} spoken
   * @returns {Promise<Buffer>}
   */
  async requestTts(spoken) {
    if (this.config.engine === 'cosyvoice') return this.requestCosyVoice(spoken);
    return this.requestGptSovits(spoken);
  }

  /**
   * 本机 CosyVoice3（WSL 里的 python，没有常驻 HTTP）
   *
   * `Speak.ps1 -Text ... -Style cute -OutputDirectory <新的空目录>` → 出 `speech.wav`。
   * 一次一句、起一次 python（实测 4 秒的话约 8~15 秒），音色用包里的 references（cute / gentle）。
   * 失败一律抛错，由调用方降级成文字——不沉默、不假装发过。
   */
  async requestCosyVoice(spoken) {
    // 优先打常驻服务（每句 8 秒左右）；服务没开时才退回「每次起一次 python」（约 2 分钟）
    const url = String(this.config.cosyvoiceUrl ?? '').trim().replace(/\/+$/, '');
    if (url) return this.requestCosyVoiceHttp(url, spoken);

    const script = String(this.config.cosyvoiceScript ?? '').trim();
    if (!script) throw new Error('没配 cosyvoiceScript（CosyVoice 的 Speak.ps1 路径）');
    const style = String(this.config.cosyvoiceStyle ?? 'cute') || 'cute';
    const timeoutMs = Number(this.config.timeoutMs) || 60_000;

    // Speak.ps1 要求输出目录是「新的或空的」，所以每次给它一个临时子目录
    const tmp = await mkdtemp(path.join(tmpdir(), 'xi-cosy-'));
    const outDir = path.join(tmp, 'out');
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            script,
            '-Text',
            spoken,
            '-Style',
            style,
            '-OutputDirectory',
            outDir,
          ],
          { windowsHide: true },
        );
        /** @type {NodeJS.Timeout|undefined} */
        let timer;
        let stderr = '';
        child.stderr?.on('data', (chunk) => {
          stderr += String(chunk);
          if (stderr.length > 4000) stderr = stderr.slice(-4000);
        });
        child.on('error', (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        });
        child.on('close', (code) => {
          if (timer) clearTimeout(timer);
          if (code === 0) resolve(null);
          else reject(new Error(`CosyVoice 退出码 ${code}：${stderr.slice(-300)}`));
        });
        timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            /* 已经退出了 */
          }
          reject(new Error(`CosyVoice 超时（${Math.round(timeoutMs / 1000)} 秒）`));
        }, timeoutMs);
      });

      const wav = await readFile(path.join(outDir, 'speech.wav'));
      if (!wav || wav.length === 0) throw new Error('CosyVoice 没产出音频');
      this.markOk();
      return wav;
    } catch (error) {
      this.markDown(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * 打常驻服务：`POST {url}/tts {text, style}` → audio/wav
   * （服务在 WSL 里跑，见 `E:\\feiyu-cosy-serve\\server.py`；模型只加载一次）
   */
  async requestCosyVoiceHttp(url, spoken) {
    const style = String(this.config.cosyvoiceStyle ?? 'cute') || 'cute';
    /*
     * 20261107：失败重试一次（等 2 秒）。
     * 为什么：宿主要重启时 CosyVoice 常驻服务跟着重来，模型要加载约 50 秒；
     * 这中间来的第一句会 `fetch failed`（实测 11:36:50 那次就是这么变成打字的，
     * 一分钟后同样的句子能合成）。等服务起来再问一次，比直接降级成文字体面。
     */
    let lastError;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const buffer = await postJsonForBuffer(
          `${url}/tts`,
          { text: spoken, style },
          Number(this.config.timeoutMs) || 60_000,
        );
        this.markOk();
        return buffer;
      } catch (error) {
        lastError = error;
        if (attempt === 1) {
          this.logger?.debug?.(
            `CosyVoice 第一次没通（${error instanceof Error ? error.message : String(error)}），2 秒后再问一次`,
          );
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
    }
    this.markDown(lastError instanceof Error ? lastError.message : String(lastError));
    throw lastError;
  }

  /** 调 GPT-SoVITS 的 /tts，参数固定，保证音色不飘 */
  async requestGptSovits(spoken) {
    const payload = {
      text: spoken,
      text_lang: this.config.textLang,
      ref_audio_path: this.config.refAudioPath,
      prompt_lang: this.config.promptLang,
      prompt_text: this.config.promptText,
      text_split_method: 'cut5',
      batch_size: 1,
      media_type: 'wav',
      streaming_mode: false,
      speed_factor: this.config.speed,
      temperature: this.config.temperature,
      top_k: this.config.topK,
      top_p: this.config.topP,
      // 固定种子：同样的文本不会每次听起来都不一样
      seed: 42,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await fetch(`${this.config.apiUrl}/tts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`TTS 返回 ${response.status} ${detail.slice(0, 120)}`.trim());
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length === 0) throw new Error('TTS 返回空音频');
      this.markOk();
      return buffer;
    } catch (error) {
      // 连不上 / 返回错误：只在翻转时喊一次，让橘子知道该去起服务了
      this.markDown(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** TTS 连不上：报一次（AGENCY 2.4 有态度的失败），不挡当轮的文字回复 */
  markDown(detail) {
    if (this.ttsDown) return;
    this.ttsDown = true;
    this.logger.warn?.(`TTS 不可用：${detail}（${this.config.apiUrl}）`);
    try {
      this.onDown(`TTS 连不上 ${this.config.apiUrl}（${String(detail).slice(0, 100)}）`);
    } catch {
      /* 旁听者出问题不影响回复 */
    }
  }

  /** 恢复：只记一行 */
  markOk() {
    if (!this.ttsDown) return;
    this.ttsDown = false;
    this.logger.info?.(`TTS 已恢复：${this.config.apiUrl}`);
  }

  /**
   * ffmpeg 转码（stdin → stdout，不落中间文件）
   * @param {Buffer} input
   * @returns {Promise<Buffer>} ffmpeg 不可用或失败时抛错
   */
  async transcode(input) {
    const ffmpeg = this.config.ffmpegPath || 'ffmpeg';
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-vn',
      '-ac',
      '1',
      '-ar',
      '24000',
      '-codec:a',
      'libmp3lame',
      '-b:a',
      '48k',
      '-f',
      'mp3',
      'pipe:1',
    ];

    return new Promise((resolve, reject) => {
      const child = spawn(ffmpeg, args, { windowsHide: true });
      /** @type {Buffer[]} */
      const chunks = [];
      /** @type {Buffer[]} */
      const errors = [];
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('ffmpeg 转码超时'));
      }, this.config.timeoutMs);

      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.stderr.on('data', (chunk) => errors.push(chunk));
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          const detail = Buffer.concat(errors).toString('utf8').trim().slice(0, 200);
          reject(new Error(`ffmpeg 退出码 ${code} ${detail}`.trim()));
          return;
        }
        const output = Buffer.concat(chunks);
        if (output.length === 0) {
          reject(new Error('ffmpeg 没有输出'));
          return;
        }
        resolve(output);
      });

      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    });
  }
}