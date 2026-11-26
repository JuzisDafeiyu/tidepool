// @ts-check
/**
 * 活力（0~100，上限 100）—— 她「还剩多少精神」
 *
 * 设计口径见 `md/migrate/空闲时间/空闲时间.md` 第七节，三条硬规矩：
 *   1. 睡到 100 封顶，不溢出；
 *   2. 靠夸一天最多回 15（+递减 + 一件成就只算一次），**不可能靠被夸续命**；
 *   3. 所有恢复共用同一个 100 的容量。
 *
 * 它是**状态**，不是配额：本模块不做「禁止她做事」的判断，只回答「现在多少、该回升多少」。
 */

export const VITALITY_MAX = 100;

/** 每分钟消耗：按「费不费神」算，不按时长瞎扣 */
export const COST_PER_MIN = {
  idle: 1 / 15, // 发呆 / 听歌 / 躺着
  video: 2 / 10, // 刷视频 / 逛帖子
  game: 3 / 10, // 要操作的游戏
  write: 1 / 15, // 写日记 / 画画
  chat: 1 / 15, // 聊天
};

/** 硬撑：活力 <10 还在玩，每小时额外 −5 */
const HARD_PUSH_THRESHOLD = 10;
const HARD_PUSH_PER_MIN = 5 / 60;

/** 一天里靠「被夸」最多回这么多 */
export const PRAISE_DAILY_CAP = 15;

/** 当天第 1~6 次被夸的回升，第 7 次起 0；合计正好等于上限 15 */
const PRAISE_STEPS = [5, 3, 2, 2, 2, 1];

/** 休息按时长（分钟）给 */
function restGain(minutes) {
  const m = Math.max(0, Number(minutes) || 0);
  if (m >= 60) return 10;
  if (m >= 30) return 6;
  if (m >= 15) return 3;
  if (m >= 5) return 1;
  return 0;
}

/** 睡多久 → 醒来多少（区间取中值，确定性便于自检） */
export function wakeVitalityAfter(hours) {
  const h = Math.max(0, Number(hours) || 0);
  if (h >= 8) return 97;
  if (h >= 6) return 85;
  if (h >= 4) return 62;
  return 35;
}

const clamp = (n) => Math.max(0, Math.min(VITALITY_MAX, Math.round(n * 100) / 100));

/**
 * @param {{value?: number, day?: string, now?: () => number}} [opts]
 */
export function createVitality(opts = {}) {
  const now = opts.now ?? Date.now;
  // 本地日期，不用 toISOString（那会按 UTC 算，凌晨 0~8 点会算成前一天）
  const dayOf = (at) => {
    const d = new Date(at);
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${m}-${day}`;
  };

  let value = clamp(opts.value ?? 80);
  let day = String(opts.day ?? dayOf(now()));
  let praiseGained = 0;
  let praiseCount = 0;
  /** @type {Set<string>} */
  let praisedEvents = new Set();

  function rollDay() {
    const today = dayOf(now());
    if (today !== day) {
      day = today;
      praiseGained = 0;
      praiseCount = 0;
      praisedEvents = new Set();
    }
  }

  return {
    get() {
      rollDay();
      return clamp(value);
    },

    /** 玩 / 做事：扣，硬撑时扣得更狠 */
    consume(kind, minutes) {
      rollDay();
      const rate = COST_PER_MIN[kind] ?? COST_PER_MIN.idle;
      const m = Math.max(0, Number(minutes) || 0);
      let cost = rate * m;
      if (value < HARD_PUSH_THRESHOLD) cost += HARD_PUSH_PER_MIN * m;
      value = clamp(value - cost);
      return { value, cost: Math.round(cost * 100) / 100, hardPush: value < HARD_PUSH_THRESHOLD };
    },

    /** 休息（nap / 发呆）：按时长 */
    rest(minutes) {
      rollDay();
      const gain = restGain(minutes);
      value = clamp(value + gain);
      return { value, gain };
    },

    /**
     * 被夸 / 被哄 / 有意思的事。
     * @param {string} [eventId] 同一件事只算一次
     */
    praise(eventId) {
      rollDay();
      const id = String(eventId ?? '').trim();
      if (id && praisedEvents.has(id)) return { value, gain: 0, why: '这件事已经算过了' };
      if (praiseGained >= PRAISE_DAILY_CAP) return { value, gain: 0, why: '今天的额度用完了' };
      const step = PRAISE_STEPS[praiseCount] ?? 0;
      const gain = Math.max(0, Math.min(step, PRAISE_DAILY_CAP - praiseGained));
      if (id) praisedEvents.add(id);
      praiseGained += gain;
      praiseCount += 1;
      value = clamp(value + gain);
      return { value, gain };
    },

    /** 睡一觉：按时长给起点，容量同样封在 100 */
    sleep(hours) {
      const target = wakeVitalityAfter(hours);
      value = clamp(Math.max(value, target));
      day = dayOf(now());
      praiseGained = 0;
      praiseCount = 0;
      praisedEvents = new Set();
      return { value, target };
    },

    /** 从盘上恢复数值（0~100；只给重启恢复用，不动当天的被夸计数） */
    setValue(next) {
      value = clamp(next);
      day = dayOf(now());
      praiseGained = 0;
      praiseCount = 0;
      praisedEvents = new Set();
      return value;
    },

    /** 给上下文用的一句话（事实，不催） */
    describe() {
      const v = this.get();
      if (v >= 85) return '精神还不错';
      if (v >= 60) return '正常';
      if (v >= 35) return '有点乏';
      if (v >= 10) return '挺累了';
      return '有点撑不住了';
    },

    snapshot() {
      rollDay();
      return { value: clamp(value), day, praiseGainedToday: praiseGained };
    },
  };
}