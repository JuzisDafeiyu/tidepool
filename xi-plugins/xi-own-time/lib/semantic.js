// @ts-check
/**
 * 按「意思」翻她自己的日子（20261106 橘子定：加语义匹配）
 *
 * 只做两件纯事：算余弦、按分数排。嵌入本身由 `xiMemory.embed()` 提供——
 * 这个文件不碰网络、不碰配置，所以能单独测（测试里喂假向量）。
 *
 * 口径：
 *   - **字面优先**：调用方先 `timeline.search`，一条没中才走这里；不是每条搜索都算向量。
 *   - **分数不给她看**：她只该知道「这是意思相近的一条」，看分数会把回忆变成打分。
 *   - 阈值宁可高一点：宁少一条，也别把不相干的旧事说成「我记得」。
 */

/** 余弦相似度；任一向量为空 / 长度不等就返回 0（不抛） */
export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 一条记录拿去做嵌入的文本：做了什么 + 当时想着什么（都算「内容」） */
export function textOfRow(row) {
  const parts = [row?.what, row?.why, row?.note, row?.how].map((part) => String(part ?? '').trim()).filter(Boolean);
  return parts.join(' ').slice(0, 300);
}

/**
 * 按相似度排序取前几条。
 *
 * @param {Array<{row: any, vec: number[]}>} items 候选（已算好向量）
 * @param {number[]} queryVec 查询向量
 * @param {{limit?: number, minScore?: number}} [opts]
 * @returns {Array<{row: any, score: number}>} 分数降序；低于 `minScore` 的不要
 */
export function rankHits(items, queryVec, opts = {}) {
  const limit = Math.max(1, Math.min(30, Number(opts.limit) || 8));
  const minScore = Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : 0.55;
  const scored = [];
  for (const item of items ?? []) {
    const score = cosine(queryVec, item?.vec ?? []);
    if (score >= minScore) scored.push({ row: item.row, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}