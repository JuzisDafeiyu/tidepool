// @ts-check
/**
 * xi-voice —— 语音域（她听得见、也说得出来）。等价搬自旧栈 `src/voice/`（20261106 补迁）。
 *
 * 两部分：
 *   1. **收**：ASR。协议端的 record 段 → SILK 解码 → 本地 faster-whisper（或远程 server.py）→ 文字。
 *   2. **说**：TTS。文本 → 口语化清洗 → GPT-SoVITS `/tts` → ffmpeg 转 mp3 → 协议端发 record 段。
 *
 * 对外只提供 `xiVoice` 服务，不在这个包里造工具：
 *   - 收语音是「消息处理的一环」，归 `xi-onebot` / `xi-dialog`（它们决定要不要调）；
 *   - 说语音要配合发送段（`xi-onebot`），也不该由这个包直接发。
 *
 * 配置键名与旧 `.env` 完全同名（AGENTS 1.3：键名同名、读不到回退旧键）。
 * 默认全关（`VOICE_ENABLED` / `VOICE_ASR_ENABLED` 旧栈的 ASR 默认是开的，这里保持旧默认）。
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { AsrService } from './lib/asr.js';
import { VoiceService, inspectText, toSpokenText } from './lib/tts.js';
import { ensureCosyVoiceService } from './lib/cosyvoice-service.js';

export const name = 'xi-voice';

/**
 * 仓库根（`xi-plugins/xi-voice/index.js` 往上三层）。
 * `.env` 里的 `data/...`、`scripts/...` 都是相对它的——宿主启动时的 cwd 是 profile 目录，
 * 不能拿 cwd 当基准（20261118：本地转写因为拼错基准报了「找不到 Python」）。
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const envBool = (key, fallback) => {
  const raw = String(process.env[key] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
};
const envInt = (key, fallback) => {
  const value = Number(String(process.env[key] ?? '').trim());
  return Number.isFinite(value) ? value : fallback;
};
const envFloat = (key, fallback) => {
  const value = Number(String(process.env[key] ?? '').trim());
  return Number.isFinite(value) ? value : fallback;
};
const envStr = (key, fallback) => String(process.env[key] ?? '').trim() || fallback;

export const Config = z.object({
  // ── 她说话 ──
  enabled: z.boolean().default(envBool('VOICE_ENABLED', false)).description('语音回复总开关'),
  apiUrl: z.string().default(envStr('VOICE_TTS_API', 'http://127.0.0.1:9880').replace(/\/+\$/, '')).description('GPT-SoVITS 地址'),
  // 20261106（Y11）：可以换成本机 WSL 里的 CosyVoice3 —— 它不是 HTTP，是一次一句调 Speak.ps1
  ttsEngine: z
    .string()
    .default(envStr('VOICE_TTS_ENGINE', 'gpt-sovits'))
    .description('TTS 引擎：gpt-sovits（HTTP，默认）/ cosyvoice（本机 WSL 的 CosyVoice3）'),
  cosyvoiceUrl: z
    .string()
    .default(envStr('VOICE_COSYVOICE_URL', 'http://127.0.0.1:9882'))
    .description('CosyVoice 常驻服务地址（WSL 里的 E:/feiyu-cosy-serve/server.py，每句约 8 秒）；留空则每次起进程（约 2 分钟）'),
  cosyvoiceScript: z
    .string()
    .default(envStr('VOICE_COSYVOICE_SCRIPT', 'E:/FeiyuVoice-CosyVoice3/Speak.ps1'))
    .description('CosyVoice3 的 Speak.ps1 路径（cosyvoiceUrl 留空时的保底）'),
  cosyvoiceStyle: z
    .string()
    .default(envStr('VOICE_COSYVOICE_STYLE', 'cute'))
    .description('CosyVoice 音色：cute / gentle'),
  cosyvoiceAutoStart: z
    .boolean()
    .default(process.env.VOICE_COSYVOICE_AUTOSTART !== 'false')
    .description('dsh 启动时顺手把 CosyVoice 常驻服务拉起来（它跑在 WSL 里，宿主重启不会带它）'),
  cosyvoiceDistro: z
    .string()
    .default(envStr('VOICE_COSYVOICE_DISTRO', 'Ubuntu-24.04'))
    .description('服务跑在哪个 WSL 发行版里'),
  cosyvoiceStartCmd: z
    .string()
    .default(
      envStr(
        'VOICE_COSYVOICE_START_CMD',
        'exec /root/cosy/bin/python -B /mnt/e/feiyu-cosy-serve/server.py >> /mnt/e/feiyu-cosy-serve/serve.log 2>&1',
      ),
    )
    .description('拉起服务要跑的 bash 命令；它作为宿主的子进程常驻（宿主重启就重来）'),
  refAudioPath: z.string().default(envStr('VOICE_REF_AUDIO', '')).description('参考音频（音色），缺了就不念'),
  promptText: z.string().default(envStr('VOICE_PROMPT_TEXT', '')).description('参考音频对应的话'),
  promptLang: z.string().default(envStr('VOICE_PROMPT_LANG', 'zh')).description('参考音频语言'),
  textLang: z.string().default(envStr('VOICE_TEXT_LANG', 'zh')).description('合成文本语言'),
  speed: z.number().default(envFloat('VOICE_SPEED', 1)).description('语速'),
  temperature: z.number().default(envFloat('VOICE_TEMPERATURE', 1)),
  topK: z.number().default(envInt('VOICE_TOP_K', 15)),
  topP: z.number().default(envFloat('VOICE_TOP_P', 1)),
  maxChars: z.number().default(envInt('VOICE_MAX_CHARS', 80)).description('私聊最多念多少字'),
  timeoutMs: z.number().default(envInt('VOICE_TIMEOUT_MS', 30_000)).description('合成 / 转码超时'),
  ffmpegPath: z.string().default(envStr('FFMPEG_PATH', '')).description('ffmpeg 路径，空=用 PATH 里的'),
  groupEnabled: z.boolean().default(envBool('VOICE_GROUP_ENABLED', false)).description('群里也出声'),
  groupOwnerOnly: z.boolean().default(envBool('VOICE_GROUP_OWNER_ONLY', true)).description('群里只认橘子本人'),
  groupMaxChars: z.number().default(envInt('VOICE_GROUP_MAX_CHARS', 30)),
  groupCooldownSec: z.number().default(envInt('VOICE_GROUP_COOLDOWN_SEC', 120)),

  // ── 她听见 ──
  asrEnabled: z.boolean().default(envBool('VOICE_ASR_ENABLED', true)).description('收语音转文字'),
  asrBaseUrl: z
    .string()
    .default(String(process.env.VOICE_ASR_BASE_URL ?? '').trim().replace(/\/+$/, ''))
    .description('远程转写地址；空=本机 Python 子进程'),
  asrToken: z.string().default(envStr('VOICE_ASR_TOKEN', '')),
  pythonPath: z.string().default(envStr('VOICE_ASR_PYTHON', 'data/tools/python312/python.exe')),
  workerScript: z.string().default(envStr('VOICE_ASR_WORKER', 'scripts/asr/worker.py')),
  modelDir: z.string().default(envStr('VOICE_ASR_MODEL', 'data/models/faster-whisper-large-v3')),
  asrLanguage: z.string().default(envStr('VOICE_ASR_LANGUAGE', 'zh')),
  computeType: z.string().default(envStr('VOICE_ASR_COMPUTE_TYPE', 'int8')),
  device: z.string().default(envStr('VOICE_ASR_DEVICE', 'cpu')),
  cpuThreads: z.number().default(envInt('VOICE_ASR_CPU_THREADS', 4)),
  idleMinutes: z.number().default(envInt('VOICE_ASR_IDLE_MINUTES', 15)),
  asrTimeoutMs: z.number().default(envInt('VOICE_ASR_TIMEOUT_MS', 60_000)),
  silkSampleRate: z.number().default(envInt('VOICE_ASR_SILK_RATE', 24_000)),
  asrTempDir: z.string().default(envStr('VOICE_ASR_TEMP_DIR', 'data/voice/inbound')),
  maxSeconds: z.number().default(envInt('VOICE_ASR_MAX_SECONDS', 120)),
});

export const inject = ['xiCore', 'xiObserve'];

/**
 * CosyVoice 常驻服务跑在 WSL 里，**dsh 重启不会把它带起来**。
 * 所以宿主启动时顺手看一眼：不在就 detached 起一个 start 脚本，不等它就绪
 * （启动那几十秒里如果有语音，会降级成文字；下一句就好了）。
 *
 * 返回：already / starting / no-url / no-script / error（测试用）
 */
export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-voice] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-voice] ${t}`),
    debug: (t) => ctx.logger?.debug?.(`[xi-voice] ${t}`),
  };
  const observe = ctx.get?.('xiObserve', false);
  /*
   * 20261107：整段装配包了 try/catch。
   * 为什么：第一次挂上去时 apply 中途挂了——日志里只有「CosyVoice 服务拉起中」，
   * 后面那句「语音域已就绪」和 `xiVoice` 都没了，而宿主只说插件「已加载」，看不到错。
   * 包一层至少能把栈打进日志，下次别再靠猜。
   */
  try {
  const cfg = { ...config };

  /** 连不上时喊一声：走观察域 → xi/error → 她决定要不要来报（AGENCY 2.4） */
  const reportDown = (component, event, message, extra) => {
    try {
      observe?.reportError?.({ component, event, message, level: 'warn', context: extra });
    } catch {
      /* 报不出去也不能影响语音本身 */
    }
  };

  const asr = new AsrService({
    config: {
      enabled: cfg.asrEnabled === true,
      baseUrl: String(cfg.asrBaseUrl ?? ''),
      root: ROOT,
      token: String(cfg.asrToken ?? ''),
      pythonPath: String(cfg.pythonPath ?? ''),
      workerScript: String(cfg.workerScript ?? ''),
      modelDir: String(cfg.modelDir ?? ''),
      language: String(cfg.asrLanguage ?? 'zh'),
      computeType: String(cfg.computeType ?? 'int8'),
      device: String(cfg.device ?? 'cpu'),
      cpuThreads: Number(cfg.cpuThreads ?? 4),
      idleMs: Number(cfg.idleMinutes ?? 15) * 60_000,
      timeoutMs: Number(cfg.asrTimeoutMs ?? 60_000),
      silkSampleRate: Number(cfg.silkSampleRate ?? 24_000),
      tempDir: String(cfg.asrTempDir ?? 'data/voice/inbound'),
      maxSeconds: Number(cfg.maxSeconds ?? 120),
    },
    logger: log,
    onDown: (detail, where) => reportDown('voice', 'asr_remote_down', detail, { where }),
  });

  const tts = new VoiceService({
    config: {
      enabled: cfg.enabled === true,
      apiUrl: String(cfg.apiUrl ?? ''),
      refAudioPath: String(cfg.refAudioPath ?? ''),
      engine: String(cfg.ttsEngine ?? 'gpt-sovits').trim() === 'cosyvoice' ? 'cosyvoice' : 'gpt-sovits',
      cosyvoiceUrl: String(cfg.cosyvoiceUrl ?? ''),
      cosyvoiceScript: String(cfg.cosyvoiceScript ?? ''),
      cosyvoiceStyle: String(cfg.cosyvoiceStyle ?? 'cute'),
      promptText: String(cfg.promptText ?? ''),
      promptLang: String(cfg.promptLang ?? 'zh'),
      textLang: String(cfg.textLang ?? 'zh'),
      speed: Number(cfg.speed ?? 1),
      temperature: Number(cfg.temperature ?? 1),
      topK: Number(cfg.topK ?? 15),
      topP: Number(cfg.topP ?? 1),
      maxChars: Number(cfg.maxChars ?? 80),
      timeoutMs: Number(cfg.timeoutMs ?? 30_000),
      ffmpegPath: String(cfg.ffmpegPath ?? ''),
    },
    logger: log,
    onDown: (detail) => reportDown('voice', 'tts_down', detail, { url: String(cfg.apiUrl ?? '') }),
  });

  /*
   * 20261107（Y11）：dsh 启动时顺手拉起 CosyVoice 常驻服务。
   * 只在她真用 cosyvoice 引擎时做；detached 起，不挡宿主启动（就绪前那句语音会降级成文字）。
   */
  if (cfg.cosyvoiceAutoStart !== false && String(cfg.ttsEngine ?? '').trim() === 'cosyvoice') {
    void ensureCosyVoiceService({
      url: String(cfg.cosyvoiceUrl ?? ''),
      distro: String(cfg.cosyvoiceDistro ?? 'Ubuntu-24.04'),
      startCmd: String(cfg.cosyvoiceStartCmd ?? ''),
      logger: log,
    });
  }

  const service = {
    asr,
    tts,
    inspect: (text, maxChars) => inspectText(text, maxChars ?? Number(cfg.maxChars ?? 80)),
    toSpokenText,
    group: {
      enabled: cfg.groupEnabled === true,
      ownerOnly: cfg.groupOwnerOnly !== false,
      maxChars: Number(cfg.groupMaxChars ?? 30),
      cooldownSec: Number(cfg.groupCooldownSec ?? 120),
    },
    /** 启动自检结果（最近一次） */
    status: { asr: { ok: false, detail: '还没自检' } },
  };

  try {
    ctx.provide?.('xiVoice', service);
  } catch (error) {
    log.warn(`xiVoice 服务注册失败：${String(error)}`);
  }

  // 启动自检放在首轮之后跑（ASR 探活要 3 秒，别挡住别人加载）
  const kick = () => {
    void asr
      .check()
      .then((result) => {
        service.status.asr = result;
        if (result.ok) log.info(`语音识别：${result.detail}`);
        else log.info(`语音识别没起来：${result.detail}`);
      })
      .catch((error) => log.warn(`语音识别自检失败：${String(error)}`));
  };
  /*
   * 用全局 setTimeout，**不要** ctx.setTimeout：
   * 它是 dsh 的 timer 服务，没在 inject 里声明就会抛
   * `cannot get property "timer" without inject`（20261107 实测：装配到这一步断，
   * 后面的 `xiVoice` 回读和「语音域已就绪」全都没了）。这里只是延后一拍，不需要宿主的 timer。
   */
  setTimeout(kick, 0);

  ctx.on?.('dispose', () => {
    try {
      asr.stop();
    } catch {
      /* 收工时停不掉也不影响退出 */
    }
  });

  log.info(
    `语音域已就绪（收：${cfg.asrEnabled === true ? '开' : '关'}${cfg.asrBaseUrl ? ' / 远程' : ' / 本地'}；说：${
      cfg.enabled === true && cfg.refAudioPath ? '开' : '关'
    }）`,
  );
  /*
   * 回读一次：`provide` 成功不等于别人 `get` 得到（20261107 就靠这行确认）。
   */
  try {
    const roundTrip = ctx.get?.('xiVoice', false);
    log.info(`xiVoice 回读：${roundTrip ? '有' : '没有'}，ready=${String(roundTrip?.tts?.ready)}`);
  } catch (error) {
    log.warn(`xiVoice 回读失败：${String(error)}`);
  }
  } catch (error) {
    log.warn(`语音域装配失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
}
