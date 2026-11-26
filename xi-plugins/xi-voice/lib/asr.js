// @ts-check
/**
 * 收语音 → 文字（等价搬自旧栈 `src/voice/asr.ts`，20261106 补迁）
 *
 * 两种模式，由 `baseUrl` 决定：
 *   - **本机**（默认，空）：协议端 record 段 → 取原始字节 → SILK 解码（silk-wasm）
 *                        → 写 16bit PCM WAV → 本地 faster-whisper 常驻子进程转写；
 *   - **远程**（非空）：同样的 wav 字节 POST 到另一台机器的 `server.py`，
 *                    模型与设备由对面启动参数决定，本机不再起 Python 子进程。
 *
 * 几条硬规矩（旧栈 ADVANCED_FEATURES 第 5 章，原样保留）：
 *   - 全本地 / 内网，绝不把语音上传到任何在线接口；
 *   - 模型常驻（本机子进程或远端服务），空闲自动卸载，不白占内存；
 *   - 任何失败都要给出原因，由调用方决定是让他再说一遍还是照常回；
 *   - 远程连不上要主动喊一声（`onDown` 回调 → 她的失败播报），不闷在日志里；
 *   - 临时音频用完立刻删，不留在磁盘上。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { decode as decodeSilk, isSilk, isWav } from 'silk-wasm';

/** 单条音频最大字节：防止有人拿超大文件撑爆内存 */
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
/** 远程模式：启动自检的探活超时（不能卡住启动） */
const REMOTE_CHECK_TIMEOUT_MS = 3_000;
/** 远程模式：转写前探活的超时——对面整机掉线时，不能跟着转写超时一起等 */
const REMOTE_PROBE_TIMEOUT_MS = 3_000;

export class AsrService {
  /**
   * @param {{ config: any, logger: any, onDown?: (detail: string, where: string) => void }} options
   */
  constructor(options) {
    this.config = options.config;
    this.logger = options.logger;
    this.onDown = options.onDown ?? (() => undefined);
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
    this.child = null;
    this.stdoutBuffer = '';
    this.seq = 0;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
    this.pending = new Map();
    /** 一次只转一条：CPU 上并发只会互相拖慢 */
    this.chain = Promise.resolve();
    this.idleTimer = null;
    this.ready = false;
    /** 远程模式当前是否连不上：只在翻转时报一次，避免每段音轨都喊 */
    this.down = false;
  }

  /** 开关开着、解释器与模型都在，才算真的能用 */
  get enabled() {
    return this.ready && this.config.enabled;
  }

  /**
   * 配置里的路径 → 绝对路径。
   *
   * 为什么不用 `process.cwd()`：宿主启动时的 cwd 是 profile 目录
   * （`C:\Users\...\.dsh\profiles\desktop`），`.env` 里写的 `data/tools/python312/python.exe`
   * 跟着它拼就成了一个不存在的路径，20261118 就是这么「找不到 Python」的。
   * 所以相对的都按 `root`（插件所在仓库的根）解；绝对路径原样。
   */
  pathOf(value) {
    return resolve(String(this.config.root || process.cwd()), String(value ?? ''));
  }

  /**
   * 启动时自检
   * - 远程模式：`GET /health`（3 秒超时），连不上就把原因说出来；
   * - 本地模式：只查文件在不在，不加载模型（8 秒起步，别拖慢启动）。
   * @returns {Promise<{ ok: boolean, detail: string }>}
   */
  async check() {
    if (!this.config.enabled) {
      this.ready = false;
      return { ok: false, detail: '语音转写没开（VOICE_ASR_ENABLED=false）' };
    }

    if (this.config.baseUrl) {
      const url = `${this.config.baseUrl}/health`;
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(REMOTE_CHECK_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        /** @type {any} */
        const payload = await response.json();
        this.ready = true;
        this.markOk();
        const running = `设备 ${payload?.device ?? '?'} / 量化 ${payload?.computeType ?? '?'} / 模型 ${payload?.model ?? '?'}`;
        return { ok: true, detail: `远程转写就绪：${this.config.baseUrl}（${running}）` };
      } catch (error) {
        this.ready = false;
        const message = error instanceof Error ? error.message : String(error);
        this.markDown(message, url);
        return { ok: false, detail: `远程转写服务连不上：${url}（${message}）` };
      }
    }

    const python = this.pathOf(this.config.pythonPath);
    if (!existsSync(python)) {
      this.ready = false;
      return { ok: false, detail: `找不到 Python：${python}` };
    }

    const worker = this.pathOf(this.config.workerScript);
    if (!existsSync(worker)) {
      this.ready = false;
      return { ok: false, detail: `找不到转写脚本：${worker}` };
    }

    const modelDir = this.pathOf(this.config.modelDir);
    if (!existsSync(join(modelDir, 'model.bin'))) {
      this.ready = false;
      return { ok: false, detail: `模型不完整：${modelDir}\\model.bin 不在` };
    }

    this.ready = true;
    return { ok: true, detail: `本地转写就绪：${modelDir}` };
  }

  /**
   * 转写一条 record；永远不抛错，失败给原因
   * @param {{ url?: string, file?: string }} source
   * @returns {Promise<{ ok: true, text: string, language: string, durationSec: number, seconds: number, sampleRate: number } | { ok: false, reason: string }>}
   */
  async transcribeRecord(source) {
    if (!(await this.ensureReady())) return { ok: false, reason: '语音转写没开' };

    const audio = await this.loadBytes(source);
    if (!audio.ok) return { ok: false, reason: audio.reason };

    const dir = this.pathOf(this.config.tempDir);
    await mkdir(dir, { recursive: true });
    const wavPath = join(dir, `in-${Date.now()}-${Math.round(Math.random() * 1000)}.wav`);

    let sampleRate = 0;
    try {
      if (isWav(audio.bytes)) {
        await writeFile(wavPath, audio.bytes);
      } else if (isSilk(audio.bytes)) {
        sampleRate = this.config.silkSampleRate;
        await writeFile(wavPath, await silkToWav(audio.bytes, sampleRate));
      } else {
        return { ok: false, reason: '这个语音格式不认识（不是 silk，也不是 wav）' };
      }

      const seconds = wavSeconds(await readFile(wavPath));
      if (seconds > this.config.maxSeconds) {
        return { ok: false, reason: `语音太长了（${Math.round(seconds)} 秒）` };
      }

      let reply = await this.request(wavPath, {});
      if (!reply.ok) return { ok: false, reason: reply.error ?? '转写失败' };

      // 采样率猜错时声音会变调、转出来基本是空的：换几个常见采样率再解一次
      if (!reply.text && sampleRate) {
        for (const rate of [16_000, 24_000, 12_000, 8_000]) {
          if (rate === sampleRate) continue;
          this.logger.debug?.(`转写为空，按 ${rate} 重试一次（原 ${sampleRate}）`);
          sampleRate = rate;
          await writeFile(wavPath, await silkToWav(audio.bytes, sampleRate));
          reply = await this.request(wavPath, {});
          if (!reply.ok) return { ok: false, reason: reply.error ?? '转写失败' };
          if (reply.text) break;
        }
      }

      return {
        ok: true,
        text: reply.text ?? '',
        language: reply.language ?? '',
        durationSec: reply.duration ?? seconds,
        seconds: reply.seconds ?? 0,
        sampleRate,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn?.(`语音转写失败：${message}`);
      return { ok: false, reason: message };
    } finally {
      await unlink(wavPath).catch(() => undefined);
    }
  }

  /**
   * 转写一个已经在本地的 WAV（视频音轨用）
   * 与 transcribeRecord 共用同一个常驻 worker 与串行队列。
   * @param {string} wavPath
   * @param {{ timeoutMs?: number, vad?: boolean, language?: string, device?: string, computeType?: string }} [options]
   */
  async transcribeFile(wavPath, options = {}) {
    if (!(await this.ensureReady())) return { ok: false, reason: '语音转写没开' };

    const path = resolve(wavPath);
    if (!existsSync(path)) return { ok: false, reason: `找不到音频文件：${basename(path)}` };

    try {
      const seconds = wavSeconds(await readFile(path));
      const reply = await this.request(path, options);
      if (!reply.ok) return { ok: false, reason: reply.error ?? '转写失败' };
      if (reply.deviceFallback) {
        // GPU 起不来不是致命错误，但必须留痕：不然下次又以为在跑 GPU
        this.logger.warn?.(`转写没走成 GPU，已退回 CPU：${reply.deviceFallback}`);
      }

      return {
        ok: true,
        text: reply.text ?? '',
        language: reply.language ?? '',
        durationSec: reply.duration ?? seconds,
        seconds: reply.seconds ?? 0,
        sampleRate: 0,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn?.(`音轨转写失败：${message}`);
      return { ok: false, reason: message };
    }
  }

  /**
   * 转写前确认能用，不可用时给出能区分原因的说法（视频路径走这个）
   * @returns {Promise<{ ok: boolean, reason: string }>}
   */
  async ensureUsable() {
    if (this.enabled) return { ok: true, reason: '' };
    if (!this.config.enabled) return { ok: false, reason: '语音转写没开（VOICE_ASR_ENABLED=false）' };
    if (this.config.baseUrl) {
      if (await this.ensureReady()) return { ok: true, reason: '' };
      return { ok: false, reason: `远程转写服务连不上：${this.config.baseUrl}（对面没开或网络不通）` };
    }
    return { ok: false, reason: '本地转写没就绪（Python 解释器或模型文件不在）' };
  }

  /** 关掉 worker（进程退出时调用） */
  stop() {
    this.clearIdle();
    const child = this.child;
    this.child = null;
    if (!child) return;

    try {
      child.stdin.write('{"op":"exit"}\n');
    } catch {
      /* 已经断了 */
    }
    const timer = setTimeout(() => child.kill(), 800);
    timer.unref?.();
    this.rejectAll(new Error('转写进程已关闭'));
  }

  // ---------- 内部 ----------

  /**
   * 取原始音频字节：支持 base64://、data:、http(s)、本地路径
   * @param {{ url?: string, file?: string }} source
   */
  async loadBytes(source) {
    const raw = String(source.url ?? '').trim();
    const file = String(source.file ?? '').trim();
    const candidate = raw || file;
    if (!candidate) return { ok: false, reason: '协议端没给语音地址' };

    try {
      if (candidate.startsWith('base64://')) {
        return { ok: true, bytes: Buffer.from(candidate.slice('base64://'.length), 'base64') };
      }
      if (candidate.startsWith('data:')) {
        const comma = candidate.indexOf(',');
        if (comma < 0) return { ok: false, reason: '语音数据格式不对' };
        return { ok: true, bytes: Buffer.from(candidate.slice(comma + 1), 'base64') };
      }
      if (/^https?:\/\//i.test(candidate)) {
        const response = await fetch(candidate, { signal: AbortSignal.timeout(15_000) });
        if (!response.ok) return { ok: false, reason: `下载语音失败：HTTP ${response.status}` };
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > MAX_AUDIO_BYTES) return { ok: false, reason: '语音文件太大' };
        return { ok: true, bytes };
      }

      const path = resolve(candidate);
      if (!existsSync(path)) return { ok: false, reason: `语音文件不在了：${path}` };
      const bytes = await readFile(path);
      if (bytes.length > MAX_AUDIO_BYTES) return { ok: false, reason: '语音文件太大' };
      return { ok: true, bytes };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `取语音失败：${message}` };
    }
  }

  /** 串行地把一条 wav 交给常驻 worker */
  async request(wavPath, options) {
    const job = this.chain.then(() => this.send(wavPath, options));
    this.chain = job.catch(() => undefined);
    return await job;
  }

  async send(wavPath, options) {
    if (this.config.baseUrl) return await this.sendRemote(wavPath, options);

    await this.ensureWorker();
    const child = this.child;
    if (!child) throw new Error('转写进程没起来');

    this.clearIdle();
    const id = ++this.seq;
    const payload =
      JSON.stringify({
        id,
        path: wavPath,
        modelDir: this.pathOf(this.config.modelDir),
        computeType: options.computeType || this.config.computeType,
        device: options.device || this.config.device,
        cpuThreads: this.config.cpuThreads,
        language: options.language ?? this.config.language,
        // 唱歌 / BGM 会被 VAD 整段滤掉，视频音轨要显式关掉
        ...(options.vad === undefined ? {} : { vad: options.vad }),
      }) + '\n';

    const limitMs =
      Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : this.config.timeoutMs;

    return await new Promise((resolveReply, rejectReply) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.logger.warn?.(`转写超时（${limitMs}ms），重启转写进程`);
        this.stop();
        rejectReply(new Error('转写超时'));
      }, limitMs);

      this.pending.set(id, { resolve: resolveReply, reject: rejectReply, timer });
      child.stdin.write(payload, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReply(error);
      });
    });
  }

  /**
   * 远程模式：把 wav 字节 POST 给对面
   * 先探活再 POST：对面要等整条转写完才回响应头，冷启动 8~15 秒，短超时会把正常请求掐掉。
   */
  async sendRemote(wavPath, options) {
    const baseUrl = this.config.baseUrl;
    const bytes = await readFile(wavPath);

    const query = new URLSearchParams();
    query.set('language', options.language ?? this.config.language);
    // 唱歌 / BGM 会被 VAD 整段滤掉，视频音轨要显式关掉
    if (options.vad !== undefined) query.set('vad', options.vad ? '1' : '0');

    /** @type {Record<string, string>} */
    const headers = { 'content-type': 'application/octet-stream' };
    if (this.config.token) headers['x-asr-token'] = this.config.token;

    const url = `${baseUrl}/transcribe?${query.toString()}`;
    const limitMs =
      Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : this.config.timeoutMs;

    const alive = await this.probe(baseUrl);
    if (!alive.ok) {
      this.markDown(alive.detail, baseUrl);
      return { id: 0, ok: false, error: `远程转写服务连不上：${baseUrl}（${alive.detail}）` };
    }

    let lastError = '转写失败';

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const totalTimer = setTimeout(() => controller.abort(), limitMs);

      try {
        const response = await fetch(url, { method: 'POST', headers, body: bytes, signal: controller.signal });

        if (response.status === 401) {
          this.markDown('口令不对（HTTP 401）', url);
          return {
            id: 0,
            ok: false,
            error: '远程转写口令不对：VOICE_ASR_TOKEN 与服务端 --token 不一致',
          };
        }
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          throw new Error(`HTTP ${response.status} ${detail.slice(0, 120)}`.trim());
        }

        /** @type {any} */
        const reply = await response.json();
        this.markOk();
        return { ...reply, id: 0 };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        this.markDown(lastError, url);
        if (attempt === 0) await new Promise((done) => setTimeout(done, 300));
      } finally {
        clearTimeout(totalTimer);
      }
    }

    return { id: 0, ok: false, error: `远程转写失败：${lastError}` };
  }

  /** 找一个还活着的对面：3 秒探活，失败即「连不上」，不等整条转写超时 */
  async probe(baseUrl) {
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) });
      if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
      return { ok: true, detail: 'ok' };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 远程连不上：只在「好 → 坏」翻转时喊一次（AGENCY 2.4 有态度的失败） */
  markDown(detail, url) {
    if (this.down) return;
    this.down = true;
    this.logger.warn?.(`远程转写不可用：${detail}（${url}）`);
    try {
      this.onDown(`远程转写连不上 ${url}（${detail}）`, url);
    } catch {
      /* 旁听者出问题不影响转写 */
    }
  }

  /** 恢复：只记一行，不再打扰他 */
  markOk() {
    if (!this.down) return;
    this.down = false;
    this.logger.info?.(`远程转写已恢复：${this.config.baseUrl}`);
  }

  /**
   * 转写前确认「真的能用」
   * 远程模式下启动探活可能因开机瞬间 / WiFi 抖一下超时，ready 为 false 时懒重试一次。
   */
  async ensureReady() {
    if (this.enabled) return true;
    if (!this.config.enabled) return false;
    if (!this.config.baseUrl) return false;

    this.logger.debug?.('远程转写上次没探活成功，转写前再试一次');
    const status = await this.check();
    return status.ok;
  }

  async ensureWorker() {
    if (this.child && this.child.exitCode === null) return;

    const python = this.pathOf(this.config.pythonPath);
    const script = this.pathOf(this.config.workerScript);
    this.logger.debug?.(`启动语音转写进程：${python} ${script}`);

    const child = spawn(python, [script], {
      cwd: process.cwd(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    });
    this.child = child;
    this.stdoutBuffer = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const line = String(chunk).trim();
      if (line) this.logger.debug?.(`whisper: ${line.slice(0, 200)}`);
    });
    child.on('error', (error) => {
      this.logger.warn?.(`转写进程异常：${error.message}`);
      this.rejectAll(new Error(`转写进程异常：${error.message}`));
      this.child = null;
    });
    child.on('exit', (code) => {
      if (code !== 0) this.logger.warn?.(`转写进程退出：code ${code}`);
      this.rejectAll(new Error('转写进程退出'));
      if (this.child === child) this.child = null;
    });
  }

  onStdout(chunk) {
    this.stdoutBuffer += chunk;
    let index = this.stdoutBuffer.indexOf('\n');
    while (index >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      index = this.stdoutBuffer.indexOf('\n');
      if (!line) continue;

      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        this.logger.debug?.(`转写输出不是 JSON：${line.slice(0, 120)}`);
        continue;
      }

      const pending = this.pending.get(reply.id);
      if (pending) {
        this.pending.delete(reply.id);
        clearTimeout(pending.timer);
        pending.resolve(reply);
      }
    }

    this.scheduleIdle();
  }

  /** 转完就清掉待办；空闲太久把模型卸了 */
  scheduleIdle() {
    this.clearIdle();
    if (this.config.idleMs <= 0) return;

    this.idleTimer = setTimeout(() => {
      this.logger.debug?.('语音转写空闲，卸载模型');
      this.stop();
    }, this.config.idleMs);
    this.idleTimer.unref?.();
  }

  clearIdle() {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  rejectAll(error) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

/** SILK → 16bit PCM WAV */
async function silkToWav(silk, sampleRate) {
  const decoded = await decodeSilk(silk, sampleRate);
  return pcmToWav(Buffer.from(decoded.data), sampleRate);
}

/**
 * 给裸 PCM 加上 WAV 头（44 字节，标准 PCM）
 * @param {Buffer} pcm
 * @param {number} sampleRate
 */
export function pcmToWav(pcm, sampleRate) {
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

/**
 * 从 WAV 里取时长（秒），解析失败返回 0
 * 不能写死偏移：SAPI / 其他工具会在 fmt 后面塞 LIST 之类的块，data 块位置不固定。
 * @param {Buffer} wav
 */
function wavSeconds(wav) {
  if (wav.length < 12 || wav.toString('ascii', 0, 4) !== 'RIFF') return 0;

  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;

  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === 'fmt ' && body + 16 <= wav.length) {
      byteRate = wav.readUInt32LE(body + 8);
    }
    if (id === 'data') {
      dataSize = Math.min(size, wav.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }

  if (!byteRate || !dataSize) return 0;
  return dataSize / byteRate;
}