// @ts-check
/**
 * 嵌入小工具（本地 Ollama）。**全仓唯一一份**（20261106 合并）。
 *
 * 合并前有两份：`xi-memory/lib/embed.js` 与 `xi-knowledge/lib/embed.js`，
 * 各自演化出了差异——记忆用 `BAAI/bge-small-zh-v1.5`、知识库用 `bge-m3`，
 * 记忆版还多 `rankByCosine` 并认旧的 `MEMORY_EMBED_*` 键。改一处漏一处。
 *
 * 现在只做三件事，**模型由调用方给**（两个域的向量空间本来就互不比较，没必要强行统一）：
 *   1. embedTexts(texts, { model }) —— 文本 → 向量（POST /api/embed）
 *   2. cosine(a, b) —— 余弦相似度
 *   3. rankByCosine(queryVec, docs, { docsVecs }) —— 用它排序
 *
 * 纯函数、零宿主依赖：插件、离线自检脚本都能直接 import。
 * Ollama 没跑时 `embedTexts` 会抛错，调用方一律当「没有向量通道」处理（关键词照常）。
 */

const DEFAULT_BASE_URL =
  process.env.MEMORY_EMBED_BASE_URL || process.env.EMBED_BASE_URL || 'http://127.0.0.1:11435';

/** 记忆域的默认模型（旧 .env 键优先，读不到回退） */
export const MEMORY_EMBED_MODEL =
  process.env.MEMORY_EMBED_MODEL || process.env.EMBED_MODEL || 'BAAI/bge-small-zh-v1.5';

/** 知识库域的默认模型 */
export const KNOWLEDGE_EMBED_MODEL = process.env.KNOWLEDGE_EMBED_MODEL || process.env.EMBED_MODEL || 'bge-m3';

/**
 * 把一串文本变成向量。
 * @param {string[]} texts
 * @param {{ baseUrl?: string, model?: string, timeoutMs?: number }} [options]
 * @returns {Promise<number[][]>}
 */
export async function embedTexts(texts, options = {}) {
  const cfg = {
    baseUrl: DEFAULT_BASE_URL,
    model: MEMORY_EMBED_MODEL,
    timeoutMs: 10_000,
    ...options,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const response = await fetch(`${cfg.baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: cfg.model, input: texts }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`embed HTTP ${response.status}`);
    /** @type {{ embeddings?: number[][] }} */
    const data = await response.json();
    return data.embeddings ?? [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 余弦相似度。长度不一致 / 空向量一律 0（不抛）。
 * @param {number[] | null | undefined} a
 * @param {number[] | null | undefined} b
 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * 用查询向量对文档打分、按相似度从高到低排序。
 * @param {number[]} queryVec
 * @param {{ text: string, meta?: object }[]} docs
 * @param {{ docsVecs?: number[][] }} [options] docsVecs 可复用（同批已经嵌入过的向量）
 */
export function rankByCosine(queryVec, docs, options = {}) {
  const scored = docs.map((doc, index) => ({
    ...doc,
    score: cosine(queryVec, options.docsVecs?.[index] ?? null),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored;
}