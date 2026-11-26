// @ts-check
/**
 * 周日晚上的「这周快过完了」——什么时候问、按周只问一次。
 *
 * 20261105 从退役的 `xi-proactive/lib/weekly.js` 搬过来（行为一字不改，只换了主人）：
 * 那套判定原来挂在旧插件的空闲轮上，旧插件一退役，她周日晚上就再也不会想起这件事。
 *
 * 口径照旧：
 *   - 只有她**正好开了一段自己的时间**才顺口问一句，不设「每周日 20:00 的复盘任务」；
 *   - 周日晚 20 点起（可配）；周一到周六不问；
 *   - 同一周只问一次；没醒、睡着了、没开段 → 这周就不问，**错过也不算欠账**。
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
 * @param {{ now?: Date, lastWeekKey?: string|null, hour?: number }} [options]
 */
export function shouldNudgeWeekly(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const hour = Number.isFinite(Number(options.hour)) ? Number(options.hour) : 20;
  if (now.getDay() !== 0) return false;
  if (now.getHours() < hour) return false;
  return options.lastWeekKey !== weekKeyOf(now);
}

/** 开段时塞给她的一句（用她自己的口吻，不是任务派单） */
export const WEEKLY_HINT =
  '（顺带提一句：这周快过完了。想写两句就写，不写也不用勉强，没人查。）';