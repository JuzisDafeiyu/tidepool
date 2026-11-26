// @ts-check
/**
 * 心情数值 → 人话（从旧栈 `src/persona/mood-words.ts` 逐字搬）。
 * 数值本身永远不给模型看，这里只负责模糊化。
 */

/** 活力的人话映射 */
export function wordOfEnergy(energy) {
  if (energy >= 75) return '精神十足';
  if (energy >= 50) return '挺活跃';
  if (energy >= 30) return '有点乏';
  return '懒洋洋的';
}

/** 情绪价的人话映射 */
export function wordOfValence(valence) {
  if (valence >= 15) return '小得意';
  if (valence >= 5) return '心情不错';
  if (valence > -5) return '平平的';
  if (valence > -15) return '有点闷';
  return '蔫蔫的，想被哄';
}

/**
 * `emitEmotion` 的 reason 是 `win：xxx` 这种机器前缀，给她看之前换成人话。
 * 回忆两处都用它（mood_history 的行、memory_recall 附的心情块），别各写一份。
 */
export function readableReason(reason) {
  if (!reason) return '';
  return String(reason)
    .replace(/^win：/, '做成了：')
    .replace(/^lose：/, '没做成：')
    .replace(/^warm：/, '暖心：')
    .trim();
}

/**
 * 表情倾向的人话映射（4.8）：跟着心情走，别在蔫的时候发狂欢表情。
 * 空串表示这会儿没合适的，宁可不配。
 */
export function wordOfStickerWord(energy, valenceScore) {
  if (valenceScore <= -15) return '求贴贴';
  if (valenceScore <= -5) return '安静';
  if (valenceScore >= 15) return '显摆';
  if (valenceScore >= 5) return '欢快';
  return energy >= 70 ? '欢快' : '';
}
