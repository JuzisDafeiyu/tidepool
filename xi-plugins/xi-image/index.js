// @ts-check
/**
 * xi-image —— 图片域（生图 / 图生图 / 看图）的第一批
 *
 * 这一批只搬**两块纯的东西**：
 *   1. 图片登记表 `lib/registry.js`（工具只给一次性 id，聊天侧拿 id 换图）；
 *   2. 真人脸检测 `lib/face.js`（「只拒绝真人脸、二次元放行」；检测器不可用就拒绝）。
 *
 * 生图链路（`client.ts` 的 ComfyUI HTTP、`workflow.ts` 的模板、`jobs.ts` 的队列、
 * `store.ts` 的落盘、`tools.ts` 的 image_gen、`comfy-server.ts` 的拉起）留到后面几批——
 * 一次搬完 82 KB 就是扯到蛋，而且那些都要真 GPU / ComfyUI 才能验。
 *
 * **不注册工具**：这一批没有对外的口。
 */
import path from 'node:path';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import z from '@deepseek-ai/schemastery';
import sharp from 'sharp';
import { createComfyClient, ImageError } from './lib/client.js';
import { ensureComfyServer } from './lib/comfy-server.js';
import { createImageJobRunner } from './lib/jobs.js';
import { createImageOutcomes, formatImageHint } from './lib/outcomes.js';
import { createImageTools } from './lib/tools.js';
import { createImagePush } from './lib/push.js';
import { createFailureReporter } from './lib/failure-report.js';
import { IMAGE_TOOL_PROMPT_HINT, looksLikeDrawRequest } from './lib/tools-hint.js';
import { registerImageHint } from './lib/prompt-hint.js';
import { checkRealFace } from './lib/face.js';
import { createImageRegistry } from './lib/registry.js';
import { createImageStore } from './lib/store.js';
import { createWorkflowLibrary, snapSide } from './lib/workflow.js';

export const name = 'xi-image';

export const Config = z.object({
  enabled: z.boolean().default(true).description('图片域的登记表与人脸检测是否装配'),
  registryTtlSec: z
    .number()
    .default(Number(process.env.IMAGE_REGISTRY_TTL_SEC ?? 300))
    .description('一次性图片 id 的保留秒数（旧键 IMAGE_REGISTRY_TTL_SEC，默认 300）'),
  faceCheck: z.boolean().default(process.env.IMAGE_FACE_CHECK !== 'false').description('图生图前查真人脸（旧键 IMAGE_FACE_CHECK，默认开）'),
  facePython: z
    .string()
    .default(process.env.IMAGE_FACE_PYTHON?.trim() || 'D:\\Comfy-Desktop\\Python312\\python.exe')
    .description('跑人脸检测的 Python（旧键 IMAGE_FACE_PYTHON）'),
  faceScript: z
    .string()
    .default(process.env.IMAGE_FACE_SCRIPT?.trim() || 'scripts/face-detect.py')
    .description('人脸检测脚本（旧键 IMAGE_FACE_SCRIPT）'),
  faceTimeoutMs: z
    .number()
    .default(Number(process.env.IMAGE_FACE_TIMEOUT_MS ?? 20_000))
    .description('人脸检测超时毫秒（旧键 IMAGE_FACE_TIMEOUT_MS）'),
  comfyUrl: z
    .string()
    .default(process.env.COMFYUI_BASE_URL || 'http://127.0.0.1:8188')
    .description('ComfyUI 地址（旧键 COMFYUI_BASE_URL；只允许本机）'),
  workflowDir: z
    .string()
    .default(process.env.COMFYUI_WORKFLOW_DIR?.trim() || 'data/comfyui/workflows')
    .description('工作流模板目录（presets.json + 模板 json）'),
  defaultPreset: z
    .string()
    .default(process.env.COMFYUI_WORKFLOW || 'qwen')
    .description('默认预设名（旧键 COMFYUI_WORKFLOW）'),
  probeTimeoutMs: z.number().default(Number(process.env.COMFYUI_PROBE_TIMEOUT_MS ?? 3_000)).description('探活超时'),
  submitTimeoutMs: z.number().default(Number(process.env.COMFYUI_SUBMIT_TIMEOUT_MS ?? 20_000)).description('提交超时'),
  objectInfoTimeoutMs: z.number().default(Number(process.env.COMFYUI_OBJECT_INFO_TIMEOUT_MS ?? 15_000)).description('节点信息超时'),
  historyTimeoutMs: z.number().default(Number(process.env.COMFYUI_HISTORY_TIMEOUT_MS ?? 10_000)).description('查历史超时'),
  transferTimeoutMs: z.number().default(Number(process.env.COMFYUI_TRANSFER_TIMEOUT_MS ?? 30_000)).description('上传/取图超时'),
  cancelTimeoutMs: z.number().default(Number(process.env.COMFYUI_CANCEL_TIMEOUT_MS ?? 5_000)).description('中断/撤销超时'),
  mongoUri: z.string().default(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017').description('任务库（连不上退回本地 JSON）'),
  mongoDb: z.string().default(process.env.MONGODB_DB || 'qq_bot').description('任务库名'),
  stateDir: z
    .string()
    .default(process.env.COMFYUI_STATE_DIR?.trim() || 'data/comfyui')
    .description('状态目录（本地兜底 jobs.json 落这里）'),
  keepDays: z.number().default(Number(process.env.COMFYUI_KEEP_DAYS ?? 30)).description('任务记录保留天数'),
  autoStart: z.boolean().default(process.env.COMFYUI_AUTOSTART === 'true').description('没在跑时自动拉起 ComfyUI（默认关）'),
  pythonPath: z.string().default(process.env.COMFYUI_PYTHON?.trim() || '').description('拉起 ComfyUI 的 Python'),
  comfyWorkdir: z.string().default(process.env.COMFYUI_DIR?.trim() || '').description('ComfyUI 源码目录（main.py 所在）'),
  startTimeoutMs: z.number().default(Number(process.env.COMFYUI_START_TIMEOUT_MS ?? 180_000)).description('等 ComfyUI 就绪的最长时间'),
  outputDir: z.string().default(process.env.COMFYUI_OUTPUT_DIR?.trim() || 'data/images').description('出图目录（按天分）'),
  uploadsDir: z.string().default(process.env.IMAGE_UPLOAD_DIR?.trim() || 'data/uploads').description('图生图源图白名单目录'),
  queueMax: z.number().default(Number(process.env.IMAGE_QUEUE_MAX ?? 2)).description('排队上限（不含正在画的那张）'),
  dailyQuota: z.number().default(Number(process.env.IMAGE_DAILY_QUOTA ?? 50)).description('每天最多画几张'),
  pollIntervalMs: z.number().default(Number(process.env.IMAGE_POLL_INTERVAL_MS ?? 1_500)).description('/history 轮询间隔'),
  firstTimeoutMs: z.number().default(Number(process.env.COMFYUI_FIRST_TIMEOUT_MS ?? 600_000)).description('本进程第一张的超时（冷启动慢）'),
  jobTimeoutMs: z.number().default(Number(process.env.COMFYUI_TIMEOUT_MS ?? 60_000)).description('之后每张的超时'),
  maxSide: z.number().default(Number(process.env.COMFYUI_MAX_SIDE ?? 1_280)).description('尺寸上限'),
  resultPush: z.boolean().default(process.env.IMAGE_RESULT_PUSH !== 'false').description('出图后推送（通道下一批接）'),
  pushWakeTimeoutMs: z.number().default(Number(process.env.IMAGE_PUSH_WAKE_TIMEOUT_MS ?? 8_000)).description('出图后等她开口的上限（毫秒）；超时就先只发图'),
  gpuExclusive: z.boolean().default(process.env.IMAGE_GPU_EXCLUSIVE === 'true').description('与他人共用显存槽（默认关，直接跑）'),
  groupEnabled: z.boolean().default(process.env.IMAGE_GROUP_ENABLED === 'true').description('群里也能画（仍然只认他；旧键 IMAGE_GROUP_ENABLED，默认关）'),
});

export const inject = ['xiCore', 'tools', 'systemPrompt'];

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-image] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-image] ${t}`),
    debug: (/** @type {string} */ t) => ctx.logger?.debug?.(`[xi-image] ${t}`),
  };

  const cfg = {
    enabled: true,
    registryTtlSec: 300,
    faceCheck: true,
    facePython: 'D:\\Comfy-Desktop\\Python312\\python.exe',
    faceScript: 'scripts/face-detect.py',
    faceTimeoutMs: 20_000,
    comfyUrl: 'http://127.0.0.1:8188',
    workflowDir: 'data/comfyui/workflows',
    defaultPreset: 'qwen',
    probeTimeoutMs: 3_000,
    submitTimeoutMs: 20_000,
    objectInfoTimeoutMs: 15_000,
    historyTimeoutMs: 10_000,
    transferTimeoutMs: 30_000,
    cancelTimeoutMs: 5_000,
    mongoUri: 'mongodb://127.0.0.1:27017',
    mongoDb: 'qq_bot',
    stateDir: 'data/comfyui',
    keepDays: 30,
    autoStart: false,
    pythonPath: '',
    comfyWorkdir: '',
    startTimeoutMs: 180_000,
    outputDir: 'data/images',
    uploadsDir: 'data/uploads',
    queueMax: 2,
    dailyQuota: 50,
    pollIntervalMs: 1_500,
    firstTimeoutMs: 600_000,
    jobTimeoutMs: 60_000,
    maxSide: 1_280,
    resultPush: true,
    gpuExclusive: false,
    groupEnabled: false,
    ...(config ?? {}),
  };
  if (cfg.enabled === false) {
    log.info('图片域没开——不提供 xiImage');
    return;
  }

  const repoRoot = String(core?.paths?.repoRoot ?? process.cwd());
  const abs = (/** @type {string} */ p) => (path.isAbsolute(p) ? p : path.join(repoRoot, p));

  const registry = createImageRegistry(Math.max(1, Number(cfg.registryTtlSec) || 300) * 1_000);

  const comfy = createComfyClient({
    baseUrl: String(cfg.comfyUrl),
    probeTimeoutMs: Number(cfg.probeTimeoutMs),
    submitTimeoutMs: Number(cfg.submitTimeoutMs),
    objectInfoTimeoutMs: Number(cfg.objectInfoTimeoutMs),
    historyTimeoutMs: Number(cfg.historyTimeoutMs),
    transferTimeoutMs: Number(cfg.transferTimeoutMs),
    cancelTimeoutMs: Number(cfg.cancelTimeoutMs),
    logger: log,
  });

  const workflows = createWorkflowLibrary({ dir: abs(String(cfg.workflowDir)), logger: log });

  /** 图生图白名单目录：入站图片降级另存也落这里（jobs 只认这底下的路径） */
  const uploadsDir = abs(String(cfg.uploadsDir));

  /**
   * 取这一轮那张图的字节，落成 jobs 认得的源图文件。
   *
   * 优先按宿主附件引用读回（**不落第二份**）；宿主没有 `readImage` 时，
   * 用入站那步降级另存的那一份（`xiTurn.images`）。用完删掉临时件。
   */
  const materializeTurnImage = async (turn) => {
    const ref = Array.isArray(turn?.imageRefs) ? turn.imageRefs[0] : null;
    if (ref) {
      const attachments = (() => {
        try {
          return ctx.get?.('attachments', false) ?? null;
        } catch {
          return null;
        }
      })();
      if (typeof attachments?.readImage === 'function') {
        const read = await attachments.readImage(ref);
        const bytes = read?.data ?? read;
        if (!bytes || !bytes.length) throw new Error('附件读回来是空的');
        await mkdir(uploadsDir, { recursive: true });
        const file = path.join(uploadsDir, `qq-src-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.png`);
        await writeFile(file, Buffer.from(bytes));
        return {
          path: file,
          cleanup: async () => {
            try {
              await unlink(file);
            } catch {
              /* 临时源图删不掉，不影响已经提交的任务 */
            }
          },
        };
      }
    }
    const fallback = Array.isArray(turn?.images) ? String(turn.images[0] ?? '') : '';
    if (fallback) return { path: fallback, cleanup: async () => {} };
    return null;
  };

  const store = createImageStore({
    uri: String(cfg.mongoUri),
    dbName: String(cfg.mongoDb),
    dir: abs(String(cfg.stateDir)),
    logger: log,
  });
  void store.init();

  /** 出图 / 失败的结果：**只记事件，不生成给人看的话**——等下一轮由她自己说 */
  const outcomes = createImageOutcomes();

  /*
   * 出图推送（B 方案，20261105 橘子拍板：图和她那句话一起发一条）。
   * 她这句走 `xiDialog.wakePrivate`；拿不到就只发图，绝不拿写死的话补位。
   */
  const push = createImagePush({
    onebot: (() => {
      try {
        return ctx.get?.('xiOnebot', false) ?? null;
      } catch {
        return null;
      }
    })(),
    ownerQq: Number(core?.ownerQq ?? 0) || 0,
    wake: (() => {
      try {
        return ctx.get?.('xiDialog', false)?.wakePrivate ?? null;
      } catch {
        return null;
      }
    })(),
    wakeTimeoutMs: Number(cfg.pushWakeTimeoutMs),
    readFile,
    /** 发完图补一条记录（旧栈等价）；写回受 xi-memory.writeEnabled 保护，关着就 no-op */
    remember: (/** @type {any} */ draft) => {
      try {
        ctx.get?.('xiMemory', false)?.appendMessage?.(draft);
      } catch (error) {
        log.warn(`出图记录没写回（不影响已发的图）：${String(error)}`);
      }
    },
    logger: log,
  });

  /** 失败留痕（经 xi-observe 落 data/errors/；取不到服务就只记日志，不抛） */
  const failureReporter = createFailureReporter({
    getObserve: () => {
      try {
        return ctx.get?.('xiObserve', false) ?? null;
      } catch {
        return null;
      }
    },
    logger: log,
  });
  /**
   * 结果出来了：如果她闲着，就叫醒一个她自己的轮次，让她自己开口。
   * **不是推送**：这里只说「该醒了」，说什么由她按 `xi:image` 段决定；
   * 开关关着 / 她在睡 / 他刚说过话 → 交给下一轮（判定在 `xi-own-time` 的 `requestRound`）。
   *
   * 20261105：原来调的是 `xiProactive`（旧空闲插件，已退役）；那套判定搬进 `xi-own-time` 了，
   * 这里改成调 `xiOwnTime`。取不到服务就静默跳过——图照出，不当成错。
   */
  const kickOwnTime = (/** @type {string} */ status) => {
    try {
      const ownTime = ctx.get?.('xiOwnTime', false) ?? null;
      const result = ownTime?.requestRound?.({ reason: 'image', delayMs: 6_000 });
      if (result?.scheduled) {
        log.info(`画图结果（${status}）→ 叫醒她一下，让她自己说`);
      } else {
        log.debug?.(`画图结果（${status}）先存着，等下一轮带给她：${result?.why ?? '她自己待着没开'}`);
      }
    } catch (error) {
      log.warn(`叫醒她失败（不影响出图）：${String(error)}`);
    }
  };

  /** 没在跑就按配置拉起 ComfyUI（runner 与工具共用同一份） */
  const ensureComfy = async () =>
    Boolean(await ensureComfyServer(
      {
        baseUrl: String(cfg.comfyUrl),
        autoStart: cfg.autoStart === true,
        pythonPath: String(cfg.pythonPath),
        workdir: String(cfg.comfyWorkdir),
        startTimeoutMs: Number(cfg.startTimeoutMs),
      },
      log,
    ));

  const runner = createImageJobRunner({
    config: {
      queueMax: Number(cfg.queueMax),
      dailyQuota: Number(cfg.dailyQuota),
      defaultPreset: String(cfg.defaultPreset),
      maxSide: Number(cfg.maxSide),
      snapSide,
      pollIntervalMs: Number(cfg.pollIntervalMs),
      firstTimeoutMs: Number(cfg.firstTimeoutMs),
      timeoutMs: Number(cfg.jobTimeoutMs),
      resultPush: cfg.resultPush !== false,
      outputDir: abs(String(cfg.outputDir)),
      uploadsDir,
      faceCheck: cfg.faceCheck !== false,
    },
    logger: log,
    client: comfy,
    library: workflows,
    store,
    registry,
    /*
     * 图生图源图重编码：ComfyUI 的 upload 要 PNG，原图可能是 jpg/webp/gif。
     * 旧栈（`src/image/tools.ts` → `reencodeSource`）就是这么干的，这里等价补上；
     * 没传这个函数时 jobs 会直接拒绝改图（「源图重编码组件不在」）。
     */
    reencodeSource: async (/** @type {string} */ filePath) =>
      sharp(filePath, { failOn: 'none' }).png().toBuffer(),
    onDone: async (/** @type {any} */ job) => {
      // 旧栈在这里给她发定死的话；现在只记下来，让她下一轮自己说
      outcomes.push({ status: 'done', job, sessionId: String(job?.sessionId ?? '') });
      log.info(`画好了 ${job.jobId.slice(0, 8)}：${job.file}`);
      kickOwnTime('done');
      // 推给她说完的那一句 + 图（一条消息）；发不出去不影响已经完成的图
      if (cfg.resultPush !== false) {
        const pushed = await push.done(job);
        if (pushed.ok) {
          log.info(`出图已推送（${pushed.withText ? '带她的话' : '只有图'}${pushed.withImage ? '' : '，图没带上'}）`);
          // 20261105 22:50：推出去之后给她留一笔，免得她下一轮被问「图呢」还回「没在画」
          runner.markPushed(job.jobId, { ok: true, withText: pushed.withText === true });
        } else log.debug?.(`出图没推成（等她自己说）：${pushed.reason ?? ''}`);
      }
    },
    onFailed: async (/** @type {any} */ job) => {
      outcomes.push({ status: 'failed', job, error: job.error, sessionId: String(job?.sessionId ?? '') });
      /*
       * 20261105 橘子：22:02 / 22:04 两次 failed，`data/errors/` 里一条都没有——
       * 日志只留了一行「画图结果（failed）」，事后查不出是显存、工作流还是超时。
       * 现在统一经 failureReporter 落进错误表（带 jobId / preset / seed / 人话原因）。
       */
      const reason = failureReporter.report(job);
      log.warn(`没画成 ${job.jobId.slice(0, 8)}：${reason}`);
      kickOwnTime('failed');
      if (cfg.resultPush !== false) {
        const pushed = await push.failed(job);
        if (!pushed.ok) log.debug?.(`失败那条没推成（等她自己说）：${pushed.reason ?? ''}`);
      }
    },
    ensureComfy,
    gpuExclusive: cfg.gpuExclusive === true,
    // U2：真接上共享显存槽（之前只传了开关，没人真去排队）
    withGpuSlot:
      cfg.gpuExclusive === true
        ? (fn) => {
            const lock = ctx.get?.('xiGpuLock', false);
            return lock?.withSlot ? lock.withSlot('image', fn) : fn();
          }
        : undefined,
    checkFace: async (/** @type {string} */ imagePath) => {
      if (cfg.faceCheck === false) return { ok: true, faces: 0, realFaces: 0 };
      return checkRealFace({
        imagePath,
        pythonPath: abs(String(cfg.facePython)),
        scriptPath: abs(String(cfg.faceScript)),
        timeoutMs: Math.max(1_000, Number(cfg.faceTimeoutMs) || 20_000),
        logger: log,
      });
    },
  });

  try {
    ctx.provide?.('xiImage', {
      registry,
      comfy,
      workflows,
      store,
      runner,
      /** 「他到底是不是让我画」的判定（工具门还没接，先把闸立住） */
      looksLikeDrawRequest,
      /** 画图/改图话术（旧栈原文；等提示词那批接进 STICKER 同款插槽） */
      promptHint: IMAGE_TOOL_PROMPT_HINT,
      /** 入站图片降级另存目录（`xi-dialog` 往这里写；jobs 只认 uploadsDir 底下） */
      imageInboxDir: () => uploadsDir,
      /** 画图结果队列：`xi-context` 的 xi:image 段每轮取一次（按会话取，别互相抢） */
      outcomes,
      renderHint: (/** @type {string} */ sessionId = '') => {
        try {
          return formatImageHint(outcomes.take(sessionId));
        } catch {
          return '';
        }
      },
      defaultPreset: String(cfg.defaultPreset),
      snapSide,
      ImageError,
      /** 没在跑就按配置拉起；起不来只告警（生图那边会如实说「没启动」） */
      // 名字必须和 jobs.js 读的 `ensureComfy` 对齐——之前写 `ensureServer`（读端永远拿不到），自动拉起从没生效过
      ensureComfy,
      /**
       * 查一张图里有没有真人脸。
       *
       * `ok=false` = **没查成**，调用方要**拒绝**这张图（不是放行）。
       */
      checkFace: async (/** @type {string} */ imagePath) => {
        if (cfg.faceCheck === false) {
          return { ok: true, faces: 0, realFaces: 0, reason: '人脸检测已关（IMAGE_FACE_CHECK=false）' };
        }
        return checkRealFace({
          imagePath,
          pythonPath: abs(String(cfg.facePython)),
          scriptPath: abs(String(cfg.faceScript)),
          timeoutMs: Math.max(1_000, Number(cfg.faceTimeoutMs) || 20_000),
          logger: log,
        });
      },
      settings: {
        faceCheck: cfg.faceCheck !== false,
        facePython: abs(String(cfg.facePython)),
        faceScript: abs(String(cfg.faceScript)),
        registryTtlSec: Number(cfg.registryTtlSec) || 300,
        comfyUrl: String(cfg.comfyUrl),
        defaultPreset: String(cfg.defaultPreset),
      },
    });
  } catch (error) {
    log.warn(`provide('xiImage') 失败：${String(error)}`);
  }

  log.info('图片域已就绪：登记表 + 人脸门 + ComfyUI 客户端 + 工作流 + 任务存储 + 队列 + 四个工具（改图待图片链路）');

  /*
   * 四个工具：本轮上下文从 `xiTurn` 懒取（dialog 可能比这里晚装配）。
   * 拿不到就一律「现在没法画图」——不猜「是不是他」。
   */
  const imageTools = createImageTools({
    runner,
    library: workflows,
    config: {
      baseUrl: String(cfg.comfyUrl),
      workflow: String(cfg.defaultPreset),
      groupEnabled: cfg.groupEnabled === true,
    },
    logger: log,
    ownerQq: Number(core?.ownerQq ?? 0) || null,
    turns: {
      get: () => {
        try {
          return ctx.get?.('xiTurn', false)?.get?.() ?? (globalThis)[Symbol.for('xi.turn')]?.get?.() ?? null;
        } catch {
          return null;
        }
      },
    },
    register: (def) => ctx.tools.register(def),
    report: (event, message) => log.warn(`${event}：${message}`),
    /** 改图要用「这条消息带来那张」的字节：按附件引用读回，降级时用另存的那份 */
    materializeTurnImage,
  });

  ctx.on?.('dispose', () => {
    for (const dispose of imageTools.disposers) {
      try {
        dispose();
      } catch {
        /* 忽略 */
      }
    }
    void runner.close();
    void store.close();
  });

  /*
   * 画图工具的使用说明（V4，等价搬旧栈 `IMAGE_TOOL_PROMPT_HINT`）。
   *
   * 旧栈是「只要这轮工具列表里有 image_generate」就把这段追加到系统提示词后面；
   * 新栈的人格段是 `complete: true`，会**吃掉所有 section**，所以只能走 `context`
   * （宿主 assemble 时 contexts 不受 complete 影响）——xi-pc 的说明也是这么挂的。
   *
   * 关闭整个图片域时 `apply` 早就 return 了，这段自然不存在；群里照旧挂着，
   * 因为工具在群里也看得见（真点下去会被权限门拒），和旧栈一致。
   */
  const disposeHint = registerImageHint(ctx.systemPrompt, log);
  if (disposeHint) imageTools.disposers.push(disposeHint);
}



