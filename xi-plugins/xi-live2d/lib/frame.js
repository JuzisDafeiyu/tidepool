// @ts-check
/**
 * 桌宠的「一帧」怎么算（20261105 重做，等同旧栈 `pet-server.moodToFrame` 的位置）。
 *
 * 旧做法是「一个 mood 快照 → 表情 / 身体 / 呼吸」，问题是**把「状态」和「反应」混成一件事**：
 * 你戳她，要等下一次 30 秒轮询才看见脸变；心情平淡时又一直是一张默认脸。
 *
 * 现在分三层叠：
 *   ① 底子（分钟级）：mood 决定平时什么样——表情倾向、抬头/身体、呼吸快慢；
 *   ② 场景（她自己的时间）：发呆 / 写日记 / 玩手机 / 睡了 → 改姿态；
 *   ③ 反应（秒级）：他戳她、她说话、他发消息、她那轮失败 → 短期盖住底子，1.5~3 秒回落。
 *
 * 前端认得的表情只有这 7 个（`electron-live2d/renderer.js` 的 EXPRESSIONS），
 * 多了会被当成 neutral，所以别在这里发明新名字。
 */

/** 前端认得的表情 */
export const EXPRESSIONS = ['neutral', 'happy', 'sleep', 'surprised', 'dizzy', 'drag'];

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * @typedef {object} MoodSnapshot
 * @property {boolean} enabled
 * @property {number} energy 0~100
 * @property {number} valence -50~50
 * @property {number} sulk 0~100
 * @property {number} distress 0~100
 */

/**
 * @typedef {object} Frame
 * @property {number} mouth
 * @property {boolean} blink
 * @property {number} head
 * @property {number} body
 * @property {number} energy
 * @property {string} expression
 */

/** 场景 → 姿态。没写到的字段沿用底子。 */
export const SCENES = {
  idle: {},
  writing: { head: -0.28 },
  phone: { head: -0.35 },
  playing: { head: -0.2 },
  sleeping: { expression: 'sleep', head: -0.2, energy: 0.2 },
  away: {},
};

/**
 * 底子：平时的样子。
 *
 * 特意改掉旧设计的三处：
 *   - `valence` **连续插值**，不再「过 ±15 才切脸」——不然大多数时间是一张面瘫脸；
 *   - `sulk` **不换 angry 脸**，改成低头 / 侧身（生气是姿态，不是贴图）；
 *   - 心情没开时用**中性**（energy 0.55），不再全 0 装关机。
 *
 * @param {{mood?: MoodSnapshot|null, scene?: string}} input
 * @returns {Frame}
 */
export function baseFrame({ mood, scene = 'idle' }) {
  const on = Boolean(mood?.enabled);
  const energy = on ? clamp(Number(mood?.energy ?? 60) / 100, 0, 1) : 0.55;
  const valence = on ? clamp(Number(mood?.valence ?? 0), -50, 50) : 0;
  const sulk = on ? Number(mood?.sulk ?? 0) : 0;
  const distress = on ? Number(mood?.distress ?? 0) : 0;

  let head = (valence / 50) * 0.55;
  let body = (valence / 50) * 0.45;
  let expression = 'neutral';

  // 20261105 橘子定的：爱心眼太怪，直接删掉——高兴就是 happy，不再有 love 这个表情。
  if (valence >= 12) expression = 'happy';

  if (sulk >= 20) {
    expression = 'neutral';
    head -= 0.45;
    body -= 0.2;
  }
  if (distress >= 8) head -= 0.2;

  /** @type {Frame & {scene?: string}} */
  const frame = {
    mouth: 0,
    blink: false,
    head: clamp(head, -1, 1),
    body: clamp(body, -1, 1),
    energy,
    expression,
    // 场景也带出去（页面只用来显示「她现在在干嘛」，不参与渲染）
    scene,
  };

  const s = SCENES[scene] ?? SCENES.idle;
  if (s.expression) frame.expression = s.expression;
  if (typeof s.head === 'number') frame.head = clamp(s.head, -1, 1);
  if (typeof s.energy === 'number') frame.energy = s.energy;
  return frame;
}

/**
 * 反应层：短暂盖住底子，到点自己掉。
 * 毫秒数就是「演多久」——够看得见，又不至于演成一直瞪着眼。
 */
export const REACTIONS = {
  // 20261105 实机：头能看见点头，脸/身几乎看不出来——原来 face 只 -0.15 抬头、body 只 0.15 倾斜，
  // 400px 的窗里等于没动。现在三个部位各给一个**看得出不一样**的动作，幅度也拉开。
  head: { expression: 'happy', head: 0.35, ms: 1500 }, // 点头
  face: { expression: 'surprised', head: -0.22, ms: 1500 }, // 一激灵：眼睛换掉 + 微微后仰
  body: { expression: 'happy', body: 0.4, head: -0.06, ms: 1400 }, // 身子晃一下
  drag: { expression: 'dizzy', ms: 2000 },
  message: { expression: 'surprised', head: 0.2, ms: 1500 },
  fail: { expression: 'neutral', head: -0.4, energy: 0.35, ms: 3000 },
  speak: { head: 0.05, ms: 600 },
};

/**
 * 把反应叠到这一帧上。
 *
 * @param {Frame} frame
 * @param {{kind: string, until: number}|null} reaction
 * @param {number} now
 * @returns {Frame}
 */
export function applyReaction(frame, reaction, now) {
  if (!reaction || now >= reaction.until) return frame;
  const spec = /** @type {any} */ (REACTIONS)[reaction.kind];
  if (!spec) return frame;
  return {
    ...frame,
    expression: spec.expression ?? frame.expression,
    head: clamp((frame.head ?? 0) + (spec.head ?? 0), -1, 1),
    body: clamp((frame.body ?? 0) + (spec.body ?? 0), -1, 1),
    ...(typeof spec.energy === 'number' ? { energy: spec.energy } : {}),
  };
}

/**
 * 一句话要说多久（毫秒）。
 *
 * 口径照旧栈：按字数 80ms、标点再停一下，夹在 0.8~20 秒。
 * 只给「开始说 / 说完」，波形由页面本地自己生成——按帧推口型会把 ws 刷成每秒几十条。
 *
 * @param {string} text
 */
export function speakDuration(text) {
  const raw = String(text ?? '');
  const chars = [...raw].filter((c) => !/\s/.test(c)).length;
  const stops = (raw.match(/[。！？!?…，,、；;：:]/g) ?? []).length;
  return clamp(Math.round(chars * 80 + stops * 120), 800, 20_000);
}