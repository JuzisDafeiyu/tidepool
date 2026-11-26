// @ts-check
/**
 * ComfyUI HTTP 客户端（等价搬自旧栈 `src/image/client.ts`）
 *
 * 只做协议层的事：探活、查节点信息、提交、查历史、取图、中断。
 * 不做参数校验（workflow 层），也不管队列（jobs 层）。
 *
 * **所有失败都抛 `ImageError`**，由上层翻成人话；这里不吞异常，
 * 否则上层分不清「没启动」和「图没画出来」。
 */

/**
 * 客户端抛出的错误，`message` 已经是能给人看的中文
 */
export class ImageError extends Error {
  /**
   * @param {string} message
   * @param {'offline'|'invalid'|'oom'|'timeout'|'unknown'} [kind]
   */
  constructor(message, kind = 'unknown') {
    super(message);
    this.name = 'ImageError';
    this.kind = kind;
  }
}

/** 判断错误信息是不是显存不足 */
export function looksLikeOom(text) {
  return /out of memory|cuda error|allocation on device|not enough memory/i.test(String(text ?? ''));
}

/**
 * @param {{baseUrl:string, probeTimeoutMs:number, submitTimeoutMs:number, objectInfoTimeoutMs:number, historyTimeoutMs:number, transferTimeoutMs:number, cancelTimeoutMs:number, logger:any}} options
 */
export function createComfyClient(options) {
  const baseUrl = String(options.baseUrl ?? '').replace(/\/+$/, '');
  const log = options.logger ?? { warn: () => {} };

  /** 探活：连不上就当作没启动 */
  async function probe() {
    try {
      const res = await fetch(`${baseUrl}/system_stats`, { signal: AbortSignal.timeout(options.probeTimeoutMs) });
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
      const data = /** @type {any} */ (await res.json());
      const device = data.devices?.[0];
      if (!device) return { ok: true, device: '未知设备' };
      const gb = Math.round((device.vram_total ?? 0) / 1024 ** 3);
      return { ok: true, device: `${device.name ?? 'GPU'} / ${gb}GB` };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 取节点信息，用于提交前校验 */
  async function objectInfo(node) {
    const path = node ? `/object_info/${encodeURIComponent(node)}` : '/object_info';
    const res = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(options.objectInfoTimeoutMs) });
    if (!res.ok) throw new ImageError(`读取 ComfyUI 节点信息失败（HTTP ${res.status}）`, 'unknown');
    return /** @type {any} */ (await res.json());
  }

  /** 提交工作流；prompt_id 自带，服务端拒绝重复 ID，天然幂等 */
  async function submit(workflow, promptId) {
    let res;
    try {
      res = await fetch(`${baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: workflow, client_id: `robot-${promptId}`, prompt_id: promptId }),
        signal: AbortSignal.timeout(options.submitTimeoutMs),
      });
    } catch (error) {
      throw new ImageError(
        `提交失败，ComfyUI 可能没在运行（${error instanceof Error ? error.message : String(error)}）`,
        'offline',
      );
    }

    const body = /** @type {any} */ (await res.json().catch(() => ({})));
    if (res.ok && !body.error) return;

    // node_errors 不能原样丢给他：翻成「缺什么」，这才是能动手修的信息
    /** @type {string[]} */
    const missingNodes = [];
    /** @type {string[]} */
    const badModels = [];
    for (const info of Object.values(body.node_errors ?? {})) {
      const detail = (/** @type {any} */ (info)).errors?.[0];
      const text = `${detail?.message ?? ''} ${detail?.details ?? ''}`;
      if (/not in list|value not in/i.test(text) && /ckpt|checkpoint|model|vae|lora/i.test(`${(/** @type {any} */ (info)).class_type} ${text}`)) {
        badModels.push(`${(/** @type {any} */ (info)).class_type ?? '节点'}：${detail?.details ?? detail?.message ?? ''}`);
      } else {
        missingNodes.push(`${(/** @type {any} */ (info)).class_type ?? '未知节点'}：${detail?.message ?? '校验失败'}`);
      }
    }

    if (badModels.length > 0) throw new ImageError(`模型文件对不上，检查 models 目录：${badModels.join('；')}`, 'invalid');
    if (missingNodes.length > 0) {
      throw new ImageError(`工作流里有节点不可用：${missingNodes.join('；')}（可能缺自定义节点）`, 'invalid');
    }
    throw new ImageError(body.error?.message ?? `提交被拒（HTTP ${res.status}）`, 'invalid');
  }

  /** 上传源图到 ComfyUI 的 input 目录，返回 LoadImage 要用的名字 */
  async function uploadImage(buffer, filename) {
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(buffer)], { type: 'image/png' }), filename);
    form.append('overwrite', 'true');

    const res = await fetch(`${baseUrl}/upload/image`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(options.transferTimeoutMs),
    });
    if (!res.ok) throw new ImageError(`上传源图失败（HTTP ${res.status}）`, 'unknown');

    const data = /** @type {any} */ (await res.json());
    if (!data.name) throw new ImageError('上传源图后没拿到文件名', 'unknown');
    return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
  }

  /** 查任务结果；没完成时返回 null */
  async function history(promptId) {
    const res = await fetch(`${baseUrl}/history/${encodeURIComponent(promptId)}`, {
      signal: AbortSignal.timeout(options.historyTimeoutMs),
    });
    if (!res.ok) return null;
    const data = /** @type {any} */ (await res.json());
    return data[promptId] ?? null;
  }

  /** 取图字节 */
  async function fetchImage(filename, subfolder = '', type = 'output') {
    const query = `filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder)}&type=${encodeURIComponent(type)}`;
    const res = await fetch(`${baseUrl}/view?${query}`, { signal: AbortSignal.timeout(options.transferTimeoutMs) });
    if (!res.ok) throw new ImageError(`取图失败（HTTP ${res.status}）`, 'unknown');
    return Buffer.from(await res.arrayBuffer());
  }

  /** 中断当前正在执行的任务（全局生效，所以机器人自己同一时刻只跑一个） */
  async function interrupt() {
    await fetch(`${baseUrl}/interrupt`, {
      method: 'POST',
      signal: AbortSignal.timeout(options.cancelTimeoutMs),
    }).catch(() => undefined);
  }

  /** 从队列里删掉还没开始的任务 */
  async function removeFromQueue(promptId) {
    await fetch(`${baseUrl}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delete: [promptId] }),
      signal: AbortSignal.timeout(options.cancelTimeoutMs),
    }).catch(() => undefined);
  }

  return {
    url: baseUrl,
    probe,
    objectInfo,
    submit,
    uploadImage,
    history,
    fetchImage,
    interrupt,
    removeFromQueue,
    /** 日志辅助：记录一次请求失败，不抛 */
    warn(message) {
      log.warn?.(message);
    },
  };
}