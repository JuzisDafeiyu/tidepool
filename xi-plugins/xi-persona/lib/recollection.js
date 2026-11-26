// @ts-check
/**
 * 回忆时附「那几天你的心情」（从旧栈 `src/memory/recollection.ts` 的 buildMoodContext 等价搬）。
 * 只读心情时间线，绝不回填 MoodState。
 */
import { readableReason, wordOfEnergy, wordOfValence } from './mood-words.js';

const MOOD_DAYS_FULL = 3;
const MOOD_DAY_ROWS = 20;

/** 同年「M月D日」，跨年「YYYY年M月D日」 */
function formatMonthDay(date, now = new Date()) {
  const prefix = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`;
  return `${prefix}${date.getMonth() + 1}月${date.getDate()}日`;
}

/**
 * 按命中记忆的时间，翻心情时间线，拼「那几天你的心情」块。
 * @param {import('./mood-log.js').MoodLog|null} log
 * @param {Date[]} times 命中的记忆时间
 * @param {'full'|'brief'} mode
 */
export async function buildMoodContext(log, times, mode = 'full') {
  if (!log || times.length === 0) return '';

  const days = new Map();
  for (const at of times) {
    if (!Number.isFinite(at.getTime())) continue;
    const start = new Date(at.getFullYear(), at.getMonth(), at.getDate());
    days.set(start.getTime(), start);
  }
  const limit = mode === 'brief' ? 1 : MOOD_DAYS_FULL;
  const picked = [...days.values()].sort((a, b) => b.getTime() - a.getTime()).slice(0, limit);
  if (picked.length === 0) return '';

  const lines = [];
  for (const start of picked) {
    const end = new Date(start.getTime() + 86_400_000 - 1);
    const rows = await log.read({ from: start, to: end, limit: MOOD_DAY_ROWS });
    const last = rows[0];
    if (!last) continue;

    // 「因为」只在起伏够大时说（|delta|≥2）；brief 模式不说原因
    const notable = mode === 'full' ? [...rows].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0] : null;
    const why =
      notable && Math.abs(notable.delta) >= 2 && notable.reason ? `（因为${readableReason(notable.reason)}）` : '';

    lines.push(`- [${formatMonthDay(start)}] 那天你：${wordOfEnergy(last.after.energy)}、${wordOfValence(last.after.valence)}${why}`);
  }

  if (lines.length === 0) return '';
  return ['【那几天你的心情】（系统按当时记下的状态整理的，不是你此刻的感受）', ...lines].join('\n');
}
