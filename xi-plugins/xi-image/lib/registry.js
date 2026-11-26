// @ts-check
/**
 * 图片登记表（等价搬自旧栈 `src/image/registry.ts`）
 *
 * 模型永远看不到 base64，也拿不到文件路径：工具只返回一个一次性 id
 * （`[图片:<jobId>]`），聊天插件拿 id 来这里换回真实图片。
 *
 * 过期或查不到就当没有，**绝不报错**——图没了是小事，不能因此把她这一轮弄崩。
 *
 * @typedef {{path:string, width:number, height:number, seed:number, prompt:string, jobId:string, expiresAt:number}} ImageArtifact
 */

/** 图片在表里的默认保留时长（毫秒），够聊天插件在当轮取到即可 */
export const DEFAULT_TTL_MS = 5 * 60_000;

/**
 * @param {number} [ttlMs]
 */
export function createImageRegistry(ttlMs = DEFAULT_TTL_MS) {
  /** @type {Map<string, ImageArtifact>} */
  const items = new Map();
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;

  /** 清掉过期的，避免长时间运行后越堆越多 */
  function sweep() {
    const now = Date.now();
    for (const [id, item] of items) {
      if (item.expiresAt <= now) items.delete(id);
    }
  }

  return {
    /**
     * 登记一张图，返回给模型看的那段标记
     * @param {Omit<ImageArtifact, 'expiresAt'>} artifact
     */
    add(artifact) {
      sweep();
      items.set(artifact.jobId, { ...artifact, expiresAt: Date.now() + ttl });
      return `[图片:${artifact.jobId}]`;
    },

    /**
     * 按 id 取图；过期或查不到返回 null
     * @param {string} id
     * @returns {ImageArtifact|null}
     */
    get(id) {
      sweep();
      const found = items.get(id);
      if (!found) return null;
      if (found.expiresAt <= Date.now()) {
        items.delete(id);
        return null;
      }
      return found;
    },

    sweep,
    /** 当前还剩几张（自检 / 排障用） */
    size() {
      sweep();
      return items.size;
    },
  };
}