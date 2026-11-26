// @ts-check
/**
 * 表情包选择算法（等价搬自旧栈 `src/stickers/picker.ts`）
 *
 * 旧做法是「发得最少 + 收藏最早」的固定轮播——同一情绪永远按同一个顺序出图，像接口。
 * 这里改成**加权随机**：偏好高的更容易中，但每次不一定是同一张；再叠新鲜度与探索，
 * 保证老图偶尔也会被翻出来。
 *
 * 全部是本地算术，不调模型，零额外成本。
 */

/**
 * 情绪 → 风格权重表：**她的口味**，写死但可调（旧栈原样）
 * @type {ReadonlyArray<{emotions:string[], weights:Record<string,number>}>}
 */
export const EMOTION_VIBE_TABLE = [
  { emotions: ['开心', '高兴', '小得意', '得意'], weights: { 沙雕: 1.4, 显摆: 1.3, 软萌: 1.0, 阴阳: 0.7 } },
  { emotions: ['委屈', '求安慰', '难过', '可怜'], weights: { 委屈巴巴: 1.5, 软萌: 1.3, 沙雕: 0.5 } },
  { emotions: ['闷气', '生气', '气鼓鼓'], weights: { 背对: 1.5, 阴阳: 1.2, 沙雕: 1.0 } },
  { emotions: ['无语', '翻白眼', '汗'], weights: { 无语: 1.5, 阴阳: 1.3, 沙雕: 0.8 } },
  { emotions: ['想念', '想你', '贴贴', '撒娇'], weights: { 贴贴: 1.5, 软萌: 1.2, 委屈巴巴: 0.9 } },
];

/** 风格没命中权重表时给的中性权重 */
export const DEFAULT_VIBE_WEIGHT = 0.8;
/** 从没发过的图按「放久了」算，给点新鲜加成 */
export const NEVER_USED_FRESHNESS = 1.3;
/** jitter 区间，避免每次都是同一张赢 */
export const JITTER_MIN = 0.85;
export const JITTER_MAX = 1.15;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * 情绪词 → 风格权重；认不出来时返回 null（只按标签匹配，权重走中性）
 * @param {string} emotion
 * @returns {Record<string,number>|null}
 */
export function resolveVibeWeights(emotion) {
  const word = String(emotion ?? '').trim().toLowerCase();
  if (!word) return null;

  for (const row of EMOTION_VIBE_TABLE) {
    if (row.emotions.some((item) => item.toLowerCase() === word)) return row.weights;
  }
  for (const row of EMOTION_VIBE_TABLE) {
    if (
      row.emotions.some((item) => {
        const value = item.toLowerCase();
        return value.includes(word) || word.includes(value);
      })
    ) {
      return row.weights;
    }
  }
  // 直接点了风格词（「委屈巴巴」「背对」）也认
  for (const row of EMOTION_VIBE_TABLE) {
    if (Object.keys(row.weights).some((vibe) => vibe.includes(word) || word.includes(vibe))) {
      return row.weights;
    }
  }
  return null;
}

/**
 * 一张图在当前情绪下的风格权重
 * 命中多个 vibe 时取最高权重——不累乘，避免风格堆叠把分数撑爆。
 * @param {string[]} vibes
 * @param {Record<string,number>|null} weights
 */
export function moodWeightFor(vibes, weights) {
  if (!weights) return DEFAULT_VIBE_WEIGHT;

  let best = 0;
  for (const vibe of vibes ?? []) {
    const value = weights[vibe];
    if (typeof value === 'number' && value > best) best = value;
  }
  return best > 0 ? best : DEFAULT_VIBE_WEIGHT;
}

/** 距离上次发送越久越加分；刚发过的压到 0.15，靠硬冷却再兜一层 */
export function freshnessOf(lastUsedAt, now) {
  if (!lastUsedAt) return NEVER_USED_FRESHNESS;

  const at = Date.parse(String(lastUsedAt));
  if (!Number.isFinite(at)) return NEVER_USED_FRESHNESS;

  const hours = (now - at) / HOUR_MS;
  if (hours < 24) return 0.15;
  if (hours < 3 * 24) return 0.5;
  if (hours < 7 * 24) return 0.8;
  if (hours >= 30 * 24) return NEVER_USED_FRESHNESS;
  return 1.0;
}

/** 偏好分映射到 0.09~1.0，避免 0 分把图彻底锁死 */
export function normAffinity(affinity) {
  const value = Number.isFinite(affinity) ? clamp(affinity, 0, 100) : 50;
  return (value + 10) / 110;
}

/** 单张图的得分：偏好 × 风格 × 新鲜度 × 抖动 */
export function scoreSticker(sticker, weights, now, jitter) {
  return (
    normAffinity(sticker.affinity) *
    moodWeightFor(sticker.vibe, weights) *
    freshnessOf(sticker.lastUsedAt, now) *
    clamp(jitter, JITTER_MIN, JITTER_MAX)
  );
}

/** 0.85 ~ 1.15 的均匀抖动 */
export function jitterOf(random) {
  return JITTER_MIN + clamp(random(), 0, 1) * (JITTER_MAX - JITTER_MIN);
}

/**
 * 按权重抽一个下标
 * 权重会先平方（由调用方做），让偏好确实能拉开差距，而不是「人人有份」。
 * @param {number[]} weights
 * @param {() => number} random
 */
export function sampleIndex(weights, random) {
  if (!weights || weights.length === 0) return -1;

  const total = weights.reduce((sum, value) => sum + Math.max(0, value), 0);
  if (total <= 0) {
    return Math.min(weights.length - 1, Math.floor(clamp(random(), 0, 1) * weights.length));
  }

  let point = clamp(random(), 0, 1) * total;
  for (let index = 0; index < weights.length; index += 1) {
    point -= Math.max(0, weights[index] ?? 0);
    if (point <= 0) return index;
  }
  return weights.length - 1;
}

const LIKE_PATTERN = /(哈哈|笑死|这图|可爱|收下了)/;
const DISLIKE_PATTERN = /(什么破图|别发|丑|烦)/;

/**
 * 本地反馈正则：只认全句级的强词。
 * 「图」这种单独的字不参与，避免正常聊天把一张图打进冷宫。
 * @param {string} text
 * @returns {'like'|'dislike'|null}
 */
export function classifyFeedback(text) {
  const value = String(text ?? '').trim();
  if (!value) return null;
  if (DISLIKE_PATTERN.test(value)) return 'dislike';
  if (LIKE_PATTERN.test(value)) return 'like';
  return null;
}

/** 30 天轻回归的间隔与系数（旧栈 4.2：防止半年前的偏好永久统治） */
export const DRIFT_INTERVAL_MS = 30 * DAY_MS;
export const DRIFT_FACTOR = 0.95;

/** @param {number} value @param {number} min @param {number} max */
export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}