// @ts-check
/**
 * 「现在」怎么说人话。
 *
 * 照旧栈 `src/agent/langchain.ts` 的 `formatNow` / `periodOf` 等价搬：
 * 她在任何一轮都该知道今天几号、星期几、是早上还是深夜——
 * 否则「该睡了」「下班了没」全是瞎猜，作息型人格也就无从谈起。
 *
 * **为什么只到「时段」、不写几点几分**（20261106）：
 * 这段文字会跟记忆一起拼成 runtime-context 快照，而快照是**存进会话历史**的
 * （dsh 的 `RuntimeContextProjection.project()` 发现文本变了就追加一条）。
 * 写到分钟，等于每分钟都算「变了」，每轮往历史里塞一条几千字的完整快照。
 * 精确钟点由 dsh 自带的 time-context（每步一条时间戳）兜着，这里只留
 * 「日期 + 星期 + 时段」——同一时段内稳定，快照就只在记忆真变时才追加。
 */

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/**
 * 一天里的哪一段（让时间和语气对得上）。
 * @param {Date} date
 * @returns {string}
 */
export function periodOf(date) {
  const hour = date.getHours();
  if (hour < 5) return '凌晨';
  if (hour < 9) return '早上';
  if (hour < 12) return '上午';
  if (hour < 14) return '中午';
  if (hour < 18) return '下午';
  if (hour < 23) return '晚上';
  return '深夜';
}

/**
 * 拼成一段给模型的运行时事实（不是命令，只是「现在」）。
 * @param {Date} now
 * @returns {string}
 */
export function formatNow(now) {
  const date = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`;
  const weekday = `星期${WEEKDAYS[now.getDay()]}`;

  return [
    '【现在】',
    `${date} ${weekday}（${periodOf(now)}）`,
    '聊天时按这个时间理解「今天」「现在」「该睡了」之类的说法，不要说自己不知道时间。',
  ].join('\n');
}