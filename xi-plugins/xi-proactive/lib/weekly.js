// @ts-check
/**
 * 周日晚上的「这周快过完了」——什么时候问、按周只问一次。
 *
 * 为什么放在这里而不是定时器：不想把它变成「每周日 20:00 的复盘任务」。
 * 只有她正好在空闲轮里醒着（`xi-proactive` 的 idle 轮）才顺口问一句；
 * 没醒、睡着了、出门了，这周就不问——**错过也不算欠账**。
 */

/** 本地日键 `YYYY-MM-DD` */
function dayKey(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 这一周的键（周一为第一天）：同一周内重复调用返回同一个值。
 * @param {Date} [date]
 * @returns {string}
 */
export function weekKeyOf(date = new Date()) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const offset = (d.getDay() + 6) % 7; // 周一 = 0，周日 = 6
  d.setDate(d.getDate() - offset);
  return dayKey(d);
}

/**
 * 这一拍要不要问「这周快过完了」。
 *
 * 口径：**周日晚上的空闲轮，且这周还没问过**。
 * 周日晚 20:00 起（可配）；周一到周六不问；同一周只问一次。
 *
 * @param {{ now?: Date, lastWeekKey?: string|null, hour?: number }} [options]
 */
export function shouldNudgeWeekly(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const hour = Number.isFinite(Number(options.hour)) ? Number(options.hour) : 20;
  if (now.getDay() !== 0) return false;
  if (now.getHours() < hour) return false;
  return options.lastWeekKey !== weekKeyOf(now);
}