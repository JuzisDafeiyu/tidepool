// @ts-check
/**
 * 生图任务执行器（等价搬自旧栈 `src/image/jobs.ts`，586 行）
 *
 * 三条硬约束（旧栈设计 10.6）：
 *   1. **工具里不做「等图」的 await** —— 提交即返回，出图在会话队列外跑完；
 *   2. 完成判定以 `/history` 轮询为准；
 *   3. 同一时刻只画一张，队列上限可配。
 *
 * 依赖全部注入（client / library / store / registry / 存图器 / GPU 槽），
 * 这样没 GPU 的机器也能把队列逻辑跑全。
 *
 * **存图**：旧栈用 `sharp` 转 jpg（摆正 EXIF、长边 2048、质量 85）。
 * 新栈默认尝试 `sharp`，没装就**明确失败**（`图拿到了但存不下来：没装 sharp`），
 * 不偷偷存成别的格式——格式变了，她发出去的东西就变了。
 */
import { createRecentTracker } from './recent.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageError, looksLikeOom } from './client.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 本地日期目录名，避免用 UTC 导致凌晨的图跑到前一天 */
export function todayDir(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/** 从 /history 的失败信息里抠出一句能看的话 */
export function extractFailure(entry) {
  const messages = JSON.stringify(entry?.status?.messages ?? []);
  if (looksLikeOom(messages)) return '显卡显存不够';
  const matched = /"exception_message"\s*:\s*"([^"]{1,200})"/.exec(messages);
  return matched ? matched[1] : 'ComfyUI 报错，没给出具体原因';
}

/** 默认存图器：sharp 转 jpg（摆正 + 长边 2048 + 质量 85） */
async function sharpSaver(raw, file) {
  let sharp;
  try {
    ({ default: sharp } = await import('sharp'));
  } catch {
    throw new ImageError('图拿到了但存不下来：没装 sharp', 'unknown');
  }
  return sharp(raw)
    .rotate()
    .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toFile(file);
}

/**
 * @param {{
 *   config: any, logger: any, client: any, library: any, store: any, registry: any,
 *   onDone: (job:any)=>Promise<void>, onFailed?: (job:any)=>Promise<void>,
 *   gpuExclusive?: boolean, withGpuSlot?: (fn:()=>Promise<any>)=>Promise<any>,
 *   ensureComfy?: ()=>Promise<boolean>, saveImage?: (raw:Buffer, file:string)=>Promise<{width?:number,height?:number}>,
 *   checkFace?: (imagePath:string)=>Promise<{ok:boolean, faces?:number, realFaces?:number, reason?:string}>,
 *   reencodeSource?: (imagePath:string)=>Promise<Buffer|null>,
 *   now?: ()=>number,
 * }} options
 */
export function createImageJobRunner(options) {
  const { config, logger, client, library, store, registry } = options;
  const clock = options.now ?? Date.now;
  const saveImage = options.saveImage ?? sharpSaver;
  const withGpuSlot = options.withGpuSlot ?? ((fn) => fn());

  /** @type {any[]} */
  const queue = [];
  /** @type {any|null} */
  let current = null;
  let pumping = false;
  /** 本进程是否已经成功出过图，决定用「首次超时」还是「常规超时」 */
  let succeededOnce = false;
  /** 上一张成功出图的参数，供「再亮一点，重画」继承 */
  let lastDone = null;
  /*
   * 20261105 22:50 橘子的真机记录：22:45:43 画好、22:46:06「出图已推送（只有图）」，
   * 22:50:04 又推了一张——两张图他都真收到了，可 22:50 他问「画到哪里了」，
   * 她回「那边又显示没在画」。原因就是这里：`status()` 只看 `current` / `queue`，
   * 刚画完、刚推出去的那几张它完全看不见，于是队列一空就报「现在没有在画」。
   * 记一小段最近画完的（带「发没发给他」），让 status() 能照实说「刚发你了」。
   */
  /** @type {Array<{jobId:string,preset:string,status:string,file?:string,at:number,pushed:boolean,withText:boolean}>} */
  /** @type {ReturnType<typeof createRecentTracker>} */
  const recent = createRecentTracker({ clock });
  const canceled = new Set();
  /** @type {Map<string, (job:any)=>void>} */
  const waiters = new Map();

  function toHuman(error) {
    if (error instanceof ImageError) return error.message;
    return error instanceof Error ? error.message : String(error);
  }

  function describeForContext() {
    const job = current;
    if (!job) return null;
    const waited = Math.max(0, Math.round((clock() - (job.startedAt ?? job.createdAt)) / 1_000));
    // Qwen-Image 比 SDXL 慢，单张按 30 秒量级估
    const remain = Math.max(1, 30 - waited);
    return `[待办] 正在画图（${job.preset}），已等 ${waited} 秒，大概还要 ${remain} 秒。被问到就说还在画，别说已经发过去了。`;
  }

  function status() {
    const job = current;
    if (job) {
      const waited = Math.round((clock() - (job.startedAt ?? job.createdAt)) / 1_000);
      const behind = queue.length > 0 ? `，后面排着 ${queue.length} 张` : '';
      return `正在画（${job.preset}，${job.width}x${job.height}，seed ${job.seed}），已经等了 ${waited} 秒${behind}。`;
    }
    const recentText = recent.summary();
    if (queue.length > 0) {
      return recentText ? `${recentText}另外排队 ${queue.length} 张，还没开始。` : `排队 ${queue.length} 张，还没开始。`;
    }
    if (recentText) return recentText;
    return '现在没有在画。';
  }

  /** 推送成功后打个戳，让 status() 知道这张真发给他了；顺手落库（重启后也查得到） */
  function markPushed(jobId, options2 = {}) {
    const ok = recent.markPushed(jobId, options2);
    void store.update(jobId, { notifiedOwner: ok ? options2.ok !== false : false }).catch(() => undefined);
    return ok;
  }

  /** 最近画完的那几张，翻成人话（status 用，测试也用它） */
  function recentSummary(maxAgeMs) {
    return recent.summary(maxAgeMs);
  }

  async function findLastDone(ownerId) {
    const recent = await store.listRecent(ownerId, 5).catch(() => []);
    const found = recent.find((item) => item.status === 'done' && item.file);
    if (found) lastDone = found;
    return found ?? null;
  }

  async function lastDoneJob(ownerId, maxAgeMs = 60 * 60 * 1000) {
    const job = lastDone && lastDone.ownerId === ownerId && lastDone.file ? lastDone : await findLastDone(ownerId);
    if (!job?.file) return null;
    const at = job.finishedAt ?? job.updatedAt ?? job.createdAt;
    if (clock() - at > maxAgeMs) return null;
    return job;
  }

  function waitFor(jobId) {
    return new Promise((resolve) => {
      waiters.set(jobId, resolve);
      // 兜底：超时上限之外再留 30 秒，避免 Promise 永远悬着
      const limit = config.firstTimeoutMs + 30_000;
      const timer = setTimeout(() => {
        if (!waiters.has(jobId)) return;
        waiters.delete(jobId);
        void store.get(jobId).then((job) => resolve(job ?? { jobId, status: 'failed', error: '等待超时' }));
      }, limit);
      timer.unref?.();
    });
  }

  function releaseWaiters(job) {
    const waiter = waiters.get(job.jobId);
    if (!waiter) return;
    waiters.delete(job.jobId);
    waiter(job);
  }

  async function finalize(job, statusValue, patch = {}) {
    Object.assign(job, patch, {
      status: statusValue,
      updatedAt: clock(),
      finishedAt: ['done', 'failed', 'canceled'].includes(statusValue) ? clock() : job.finishedAt,
    });
    await store.update(job.jobId, { status: statusValue, ...patch, finishedAt: job.finishedAt }).catch(() => undefined);
    canceled.delete(job.jobId);
    releaseWaiters(job);
    if (['done', 'failed', 'canceled'].includes(statusValue)) {
      recent.record({ jobId: job.jobId, preset: job.preset, status: statusValue, file: job.file });

    }
    return job;
  }

  /**
   * 提交一个生图任务
   * @param {any} params 已校验的参数
   * @param {{ownerId:string, sessionId:string}} ctx 发起人与会话
   */
  async function submit(params, ctx) {
    // 「再亮一点，重画」：继承上一张的预设、尺寸、步数与 seed，只换提示词
    const base = params.reuseLast ? lastDone ?? (await findLastDone(ctx.ownerId)) : null;
    // 上一张的预设可能已经被删掉了，沿用时要确认它还在
    const known = await library.presets().catch(() => ({}));
    const basePreset = base?.preset && known[base.preset] ? base.preset : '';
    const presetName = params.preset?.trim() || (params.image ? 'img2img' : '') || basePreset || config.defaultPreset || config.workflow;

    // 队列上限：超过就直接拒绝，别让他以为在画其实排到天边
    if (current && queue.length >= config.queueMax) {
      return { ok: false, reply: `还排着 ${queue.length} 张呢，等这几张画完再说吧。` };
    }

    const usedToday = await store.countToday(ctx.ownerId);
    if (usedToday >= config.dailyQuota) {
      return { ok: false, reply: `今天的 ${config.dailyQuota} 张额度用完了，明天再画吧。` };
    }

    /*
     * 生图前确保 ComfyUI 在线：先探一次，**在线就直接画（零成本）**；
     * 不在线就后台拉起、立刻回执，让他过会儿再试，而不是陪着等两分钟。
     */
    if (options.ensureComfy) {
      const warm = await client.probe();
      if (!warm.ok) {
        void options.ensureComfy().then((ready) => {
          if (!ready) logger.warn('ComfyUI 后台启动后仍不可用，需要手动排查或稍后重试');
        });
        return {
          ok: false,
          reply:
            '画图服务还没起来，我正在后台启动它（第一次要一两分钟）。等我这边好了再让我画，或者过一小会儿直接再试一次。',
        };
      }
    }

    const probe = await client.probe();
    if (!probe.ok) {
      return { ok: false, reply: `ComfyUI 没启动（${client.url}），我没法画。需要先把它跑起来。` };
    }

    // 源图：先过白名单，再过人脸检测（只拒真人），最后重编码上传
    let sourceAbs;
    let comfyImage;
    if (params.image) {
      const uploadsRoot = String(config.uploadsDir ?? '');
      const candidate = String(params.image);
      if (uploadsRoot && candidate !== uploadsRoot && !candidate.startsWith(`${uploadsRoot}/`) && !candidate.startsWith(`${uploadsRoot}\\`)) {
        return { ok: false, reply: '只能改你刚发过来的那张图，别的路径我不读。' };
      }

      if (config.faceCheck && typeof options.checkFace === 'function') {
        const check = await options.checkFace(candidate);
        if (!check.ok) {
          return { ok: false, reply: `没法确认这张图里有没有真人（${check.reason ?? '检测器没起来'}），先不改了。` };
        }
        if (check.realFaces > 0) {
          return { ok: false, reply: '这张里是真人脸，我不改真人照片。二次元或者其他图都可以。' };
        }
      }

      try {
        const png = await (options.reencodeSource ? options.reencodeSource(candidate) : Promise.resolve(null));
        if (!png) throw new ImageError('源图重编码组件不在（图片域后面补）', 'invalid');
        comfyImage = await client.uploadImage(png, `robot-src-${Date.now()}.png`);
        sourceAbs = candidate;
        logger.info(`图生图源图已上传：${comfyImage}`);
      } catch (error) {
        return { ok: false, reply: toHuman(error) };
      }
    }

    const scene = String(params.prompt ?? '').trim();
    const seed = params.seed ?? base?.seed ?? Math.floor(Math.random() * 2 ** 32);
    const rawWidth = params.width ?? base?.width;
    const rawHeight = params.height ?? base?.height;
    const size = {
      width: rawWidth ? config.snapSide ? config.snapSide(Math.min(rawWidth, config.maxSide)) : Math.min(rawWidth, config.maxSide) : undefined,
      height: rawHeight ? config.snapSide ? config.snapSide(Math.min(rawHeight, config.maxSide)) : Math.min(rawHeight, config.maxSide) : undefined,
    };

    let built;
    try {
      built = await library.build(presetName, scene, {
        seed,
        negative: params.negative,
        steps: params.steps ?? base?.steps,
        denoise: params.denoise ?? base?.denoise,
        image: comfyImage,
        ...size,
      });
    } catch (error) {
      return { ok: false, reply: toHuman(error) };
    }

    try {
      const info = await client.objectInfo();
      await library.validate(built.workflow, info);
    } catch (error) {
      return { ok: false, reply: toHuman(error) };
    }

    const job = {
      jobId: randomUUID(),
      promptId: randomUUID(),
      ownerId: ctx.ownerId,
      sessionId: ctx.sessionId,
      mode: comfyImage ? 'img2img' : 'txt2img',
      source: sourceAbs,
      comfyImage,
      denoise: params.denoise ?? base?.denoise,
      preset: presetName,
      scene,
      prompt: String(built.values.prompt ?? scene),
      negative: String(built.values.negative ?? ''),
      width: built.size[0],
      height: built.size[1],
      steps: Number(built.values.steps ?? 28),
      cfg: Number(built.values.cfg ?? 6),
      seed,
      status: 'queued',
      createdAt: clock(),
      updatedAt: clock(),
    };

    try {
      await client.submit(built.workflow, job.promptId);
    } catch (error) {
      return { ok: false, reply: toHuman(error) };
    }

    await store.create(job).catch((error) => {
      logger.warn(`生图任务落库失败：${error instanceof Error ? error.message : String(error)}`);
    });
    logger.info(`生图任务已提交 ${job.jobId.slice(0, 8)} preset=${presetName} ${job.width}x${job.height} seed=${seed}`);

    queue.push(job);
    void pump();

    // 同步等待是例外情况：他明确说「画完再回我」
    if (params.wait) {
      const done = await waitFor(job.jobId);
      if (done.status === 'done' && done.file) {
        const marker = registry.add({
          path: done.file,
          width: done.width,
          height: done.height,
          seed: done.seed,
          prompt: done.prompt,
          jobId: done.jobId,
        });
        return { ok: true, job: done, reply: `${marker} 画好了，${done.width}x${done.height}，seed ${done.seed}。`, marker };
      }
      return { ok: false, job: done, reply: `没画成：${done.error ?? '原因不明'}` };
    }

    const ahead = queue.length - 1 + (current && current.jobId !== job.jobId ? 1 : 0);
    const waitHint = ahead > 0 ? `前面还有 ${ahead} 张，` : '';
    return { ok: true, job, reply: `开始画了，${waitHint}大概二三十秒。画好我直接发你，这期间照样能聊别的。` };
  }

  /** 取消：正在跑的中断，还在排队的直接撤回 */
  async function cancel(jobId) {
    const targetId = jobId ?? current?.jobId ?? queue[0]?.jobId;

    const index = targetId ? queue.findIndex((item) => item.jobId === targetId) : -1;
    if (index >= 0) {
      const [removed] = queue.splice(index, 1);
      canceled.add(removed.jobId);
      // 它已经在 ComfyUI 的队列里了，不删掉的话显卡会白跑一张
      await client.removeFromQueue(removed.promptId);
      await finalize(removed, 'canceled', { error: '他喊停' });
      return '已经从队列里撤了。';
    }

    if (!current || (targetId && current.jobId !== targetId)) return '现在没有在画的东西。';

    canceled.add(current.jobId);
    // /interrupt 是全局的，所以机器人侧必须保证同一时刻只有一张
    await client.interrupt();
    await client.removeFromQueue(current.promptId);
    await finalize(current, 'canceled', { error: '他喊停' });
    return '停了，要重画说一声。';
  }

  /** 优雅关闭：中断当前任务 */
  async function close() {
    if (!current) return;
    canceled.add(current.jobId);
    await client.interrupt();
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length > 0) {
        const job = queue.shift();
        if (!job) break;
        current = job;
        try {
          if (options.gpuExclusive) await withGpuSlot(() => runOne(job));
          else await runOne(job);
        } catch (error) {
          logger.error?.('生图任务异常：', error);
          await finalize(job, 'failed', { error: toHuman(error) });
        } finally {
          current = null;
        }

        // 失败也要告诉他：否则他以为还在画，图就这么「不见了」
        if (job.status === 'failed' && options.onFailed) {
          await options.onFailed(job).catch((error) => {
            logger.warn(`生图失败通知失败：${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }
    } finally {
      pumping = false;
    }
  }

  function pickImage(entry) {
    for (const output of Object.values(entry?.outputs ?? {})) {
      const image = output?.images?.[0];
      if (image?.filename) {
        return { filename: image.filename, subfolder: image.subfolder ?? '', type: image.type ?? 'output' };
      }
    }
    return null;
  }

  async function runOne(job) {
    if (canceled.has(job.jobId)) return;

    job.status = 'running';
    job.startedAt = clock();
    await store.update(job.jobId, { status: 'running', startedAt: job.startedAt }).catch(() => undefined);

    // OOM 只降一档，重试一次；第二次还不行就老实说显存不够
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const width = attempt === 0 ? job.width : Math.max(64, Math.round((job.width * 0.75) / 8) * 8);
      const height = attempt === 0 ? job.height : Math.max(64, Math.round((job.height * 0.75) / 8) * 8);

      let built;
      try {
        built = await library.build(job.preset, job.scene, {
          seed: job.seed,
          width,
          height,
          steps: job.steps,
          negative: job.negative,
          denoise: job.denoise,
          image: job.comfyImage,
        });
      } catch (error) {
        await finalize(job, 'failed', { error: toHuman(error) });
        return;
      }

      // attempt 0 的工作流在 submit() 阶段已经提交过了，这里只轮询
      const promptId = attempt === 0 ? job.promptId : randomUUID();
      if (attempt > 0) {
        job.promptId = promptId;
        job.width = width;
        job.height = height;
        await store.update(job.jobId, { promptId, width, height }).catch(() => undefined);
        try {
          await client.submit(built.workflow, promptId);
        } catch (error) {
          await finalize(job, 'failed', { error: toHuman(error) });
          return;
        }
      }

      const timeoutMs = succeededOnce ? config.timeoutMs : config.firstTimeoutMs;
      const deadline = clock() + timeoutMs;
      let entry = null;

      while (clock() < deadline) {
        if (canceled.has(job.jobId)) return;
        await sleep(config.pollIntervalMs);
        entry = await client.history(promptId).catch(() => null);
        if (entry) break;
      }

      if (!entry) {
        await client.interrupt().catch(() => undefined);
        await finalize(job, 'failed', {
          error: `等太久（${Math.round(timeoutMs / 1000)} 秒）还没画出来，先放弃了`,
        });
        return;
      }

      if (entry.status?.status_str && entry.status.status_str !== 'success') {
        const reason = extractFailure(entry);
        if (looksLikeOom(reason) && attempt === 0) {
          logger.warn(`显存不足，降到 ${Math.round(job.width * 0.75)}x${Math.round(job.height * 0.75)} 重试一次`);
          continue;
        }
        await finalize(job, 'failed', { error: looksLikeOom(reason) ? '显卡扛不住这个尺寸' : reason });
        return;
      }

      const image = pickImage(entry);
      if (!image) {
        await finalize(job, 'failed', { error: '任务完成了，但没产出图' });
        return;
      }

      let file;
      let meta;
      try {
        const raw = await client.fetchImage(image.filename, image.subfolder, image.type);
        const dir = join(String(config.outputDir), todayDir(new Date(clock())));
        await mkdir(dir, { recursive: true });
        file = join(dir, `${job.jobId.slice(0, 8)}.jpg`);
        meta = (await saveImage(raw, file)) ?? {};
      } catch (error) {
        await finalize(job, 'failed', { error: `图拿到了但存不下来：${toHuman(error)}` });
        return;
      }

      succeededOnce = true;
      lastDone = job;
      const done = await finalize(job, 'done', {
        file,
        width: meta.width ?? job.width,
        height: meta.height ?? job.height,
        durationMs: clock() - (job.startedAt ?? clock()),
      });

      if (config.resultPush) {
        await options.onDone(done).catch((error) => {
          logger.warn(`生图推送失败：${error instanceof Error ? error.message : String(error)}`);
        });
      }
      return;
    }
  }

  return {
    get busy() {
      return current !== null;
    },
    get pending() {
      return queue.length;
    },
    submit,
    cancel,
    close,
    status,
    describeForContext,
    lastDoneJob,
    markPushed,
    recentSummary,
    /** 等当前队列排空（自检用；生产不需要） */
    async idle() {
      while (pumping || queue.length > 0) await sleep(10);
    },
  };
}





