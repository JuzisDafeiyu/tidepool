// @ts-check
/**
 * 她的「经历」：一次活动一行，append-only。
 *
 * 为什么单独存：记忆（memories）是「关于他 / 她相信什么」，经历是「我做过什么」。
 * 后者是性格的原材料——做过很多次的事才会变成偏好，偏好才会变成习惯。
 * 不塞进 memories：那是回忆，这是流水；流水可以淡、可以归档，不能每轮注入。
 *
 * 落盘：`data/experience/YYYY-MM.jsonl`（按月分文件，和日记一个习惯；坏了只丢一个月）。
 *
 * @typedef {{ v: 1, at: string, kind: string, title: string, detail?: string, feeling?: 'like'|'ok'|'meh'|'bad', durationMin?: number, source?: string }} Experience
 */

import fs from 'node:fs';
import path from 'node:path';

/** 只留这几种 kind；别的归 other（防止脏数据把统计弄花） */
export const EXPERIENCE_KINDS = ['watch', 'game', 'phone', 'mc', 'stardew', 'spire', 'read', 'write', 'peek', 'idle', 'other'];

/** 一行最多多长（防止把整段模型输出塞进来） */
const MAX_TITLE = 80;
const MAX_DETAIL = 200;

/** 本地月键 `YYYY-MM` */
function monthKey(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

/** 本地日键 `YYYY-MM-DD` */
function dayKey(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 本地时段（和 xi-context 的「现在」同一套口径） */
function periodOf(date) {
  const hour = date.getHours();
  if (hour < 5) return '凌晨';
  if (hour < 9) return '早上';
  if (hour < 12) return '上午';
  if (hour < 14) return '中午';
  if (hour < 18) return '下午';
  if (hour < 23) return '晚上';
  return '深夜';
}

/** 压成一行、限长 */
function clip(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * 查账用（同步版）：文件现在多大（不存在算 0）。
 *
 * 用「字节数差」而不是「读末尾比对」：两份会话可能同时写，读完尾巴的瞬间别人追加了，
 * 就会被误判成没写进去、再补一条。追加只在末尾，`写完 - 写前 == 这行字节数` 已足够。
 * 只证明「进了文件」，不证明已刷盘。
 *
 * @param {string} file
 * @returns {number}
 */
function statSizeOfSync(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * 建一个经历仓库。
 * @param {string} dir `data/experience`
 * @param {{ warn?: (msg: string) => void }} [logger]
 */
export function createExperienceStore(dir, logger = {}) {
  fs.mkdirSync(dir, { recursive: true });

  /** 路径：按月 */
  const fileOf = (date) => path.join(dir, `${monthKey(date)}.jsonl`);

  return {
    /**
     * 记一次经历（失败只告警，不挡她正在做的事）。
     *
     * @param {{ kind?: string, title: string, detail?: string, feeling?: string, durationMin?: number, source?: string, at?: Date }} entry
     * @returns {Experience | null}
     */
    note(entry) {
      const title = clip(entry?.title, MAX_TITLE);
      if (!title) return null;
      const at = entry.at instanceof Date && Number.isFinite(entry.at.getTime()) ? entry.at : new Date();
      /** @type {Experience} */
      const row = {
        v: 1,
        at: at.toISOString(),
        kind: EXPERIENCE_KINDS.includes(String(entry.kind)) ? String(entry.kind) : 'other',
        title,
      };
      const detail = clip(entry.detail, MAX_DETAIL);
      if (detail) row.detail = detail;
      if (['like', 'ok', 'meh', 'bad'].includes(String(entry.feeling))) {
        row.feeling = /** @type {'like'|'ok'|'meh'|'bad'} */ (entry.feeling);
      }
      if (Number.isFinite(Number(entry.durationMin)) && Number(entry.durationMin) > 0) {
        row.durationMin = Math.min(24 * 60, Math.round(Number(entry.durationMin)));
      }
      if (entry.source) row.source = clip(entry.source, 40);

      try {
        const file = fileOf(at);
        const line = `${JSON.stringify(row)}\n`;
        const expected = Buffer.byteLength(line, 'utf8');
        const before = statSizeOfSync(file);
        fs.appendFileSync(file, line, 'utf8');
        // 查账：字节数没长到该长的量 = 这条没真落下来（见待办 G1）
        if (statSizeOfSync(file) - before !== expected) {
          logger.warn?.(`记经历写盘对不上：期望 +${expected} 字节 —— ${file}`);
          return null;
        }
        return row;
      } catch (error) {
        logger.warn?.(`记经历失败：${String(error)}`);
        return null;
      }
    },

    /**
     * 最近 N 天的经历（新 → 旧）。
     * @param {number} days
     * @param {{ limit?: number, at?: Date }} [options]
     * @returns {Experience[]}
     */
    recent(days = 7, options = {}) {
      const now = options.at instanceof Date ? options.at : new Date();
      const limit = Math.max(1, Math.min(500, Number(options.limit ?? 100)));
      const since = now.getTime() - Math.max(1, days) * 86_400_000;

      /** @type {Experience[]} */
      const out = [];
      // 最多读本月 + 上个月（跨月 7 天足够）
      const months = new Set([monthKey(now), monthKey(new Date(now.getTime() - 31 * 86_400_000))]);
      for (const key of months) {
        const file = path.join(dir, `${key}.jsonl`);
        let text = '';
        try {
          text = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const row = /** @type {Experience} */ (JSON.parse(line));
            const at = Date.parse(String(row.at ?? ''));
            if (!Number.isFinite(at) || at < since) continue;
            out.push(row);
          } catch {
            /* 坏行跳过 */
          }
        }
      }
      out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      return out.slice(0, limit);
    },

    /**
     * 最近 N 天的概览（给注入用；带最近几条的具体内容，不返回全部明细）。
     * @param {number} days
     * @param {{ at?: Date }} [options]
     */
    summary(days = 7, options = {}) {
      const now = options.at instanceof Date ? options.at : new Date();
      const rows = this.recent(days, { at: now });
      /** @type {Map<string, number>} */
      const byKind = new Map();
      /** @type {Map<string, number>} */
      const byTitle = new Map();
      for (const row of rows) {
        byKind.set(row.kind, (byKind.get(row.kind) ?? 0) + 1);
        byTitle.set(row.title, (byTitle.get(row.title) ?? 0) + 1);
      }

      // 短时间的兴致：最近 24 小时同一件事做了几次（只影响语气/选择，不改长期口味）
      const since24 = now.getTime() - 86_400_000;
      /** @type {Map<string, number>} */
      const today = new Map();
      for (const row of rows) {
        if (Date.parse(row.at) < since24) continue;
        today.set(row.title, (today.get(row.title) ?? 0) + 1);
      }

      // 习惯：最近这些天反复出现的模式（现算，不落库）
      /** @type {string[]} */
      const habits = [];
      for (const [title, count] of [...byTitle.entries()].sort((a, b) => b[1] - a[1])) {
        if (count < 3) continue;
        habits.push(`「${title}」最近 ${days} 天做了 ${count} 次`);
        if (habits.length >= 2) break;
      }
      // 同一件事总在同一个时段 → 「你最近常在晚上写东西」
      /** @type {Map<string, Set<string>>} */
      const slots = new Map();
      for (const row of rows) {
        const at = new Date(row.at);
        const slot = `${row.kind}|${periodOf(at)}`;
        const set = slots.get(slot) ?? new Set();
        set.add(`${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`);
        slots.set(slot, set);
      }
      for (const [slot, dates] of slots) {
        if (dates.size < 3 || habits.length >= 3) continue;
        const [kind, period] = slot.split('|');
        habits.push(`你最近常在${period}${KIND_LABELS[kind] ?? '做点什么'}`);
      }

      return {
        days,
        total: rows.length,
        byKind: [...byKind.entries()].sort((a, b) => b[1] - a[1]),
        byTitle: [...byTitle.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5),
        // 最近几件的具体内容：只有数字没有细节，她等于什么都没想起来
        recent: rows.slice(0, 5),
        habits,
        today: [...today.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3),
        last: rows[0] ?? null,
        lastAt: rows[0] ? Date.parse(rows[0].at) : 0,
      };
    },
  };
}

/** kind 的人话（不给她看英文枚举） */
const KIND_LABELS = {
  watch: '看视频',
  game: '玩游戏',
  phone: '玩手机',
  mc: '玩我的世界',
  stardew: '玩星露谷',
  spire: '打杀戮尖塔',
  read: '翻资料',
  write: '写东西',
  peek: '看一眼他',
  idle: '自己待着',
  other: '做点别的',
};

/** 哪个 kind 用「次」、哪个用「篇」 */
const KIND_UNITS = { write: '篇', read: '次', watch: '次', game: '次', phone: '次', mc: '次', stardew: '次', spire: '次', peek: '次', idle: '段', other: '次' };

/**
 * 把一条经历说成人话：`11月2日 16:30 写日记：「他今天…」`
 *
 * @param {Experience} row
 * @param {{ detailMax?: number }} [options]
 */
export function formatExperienceLine(row, options = {}) {
  const detailMax = Math.max(10, Number(options.detailMax ?? 80));
  const at = new Date(row.at);
  const stamp = `${at.getMonth() + 1}月${at.getDate()}日 ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const label = KIND_LABELS[row.kind] ?? '做点什么';
  const rawTitle = String(row.title ?? '').trim();
  // 标题和类别在说同一件事时（「看一眼他」+「他在忙什么」）别重复一遍
  const showTitle = rawTitle && rawTitle !== label && !label.includes(rawTitle) && !rawTitle.includes(label);
  const title = showTitle ? `「${rawTitle}」` : '';
  const rawDetail = String(row.detail ?? '').replace(/\s+/g, ' ').trim();
  const detail = rawDetail
    ? `：${rawDetail.length <= detailMax ? rawDetail : `${rawDetail.slice(0, detailMax)}…`}`
    : '';
  return `${stamp} ${label}${title}${detail}`;
}

/**
 * 最近几件事的明细（她翻自己 / 工具返回用）。
 *
 * @param {Experience[]} rows 新 → 旧
 * @param {{ limit?: number, detailMax?: number }} [options]
 */
export function formatExperienceLines(rows, options = {}) {
  const limit = Math.max(1, Math.min(50, Number(options.limit ?? 8)));
  return (rows ?? []).slice(0, limit).map((row) => formatExperienceLine(row, options));
}

/**
 * 把最近的日子说成人话（注入用）。
 *
 * 只给事实：做了什么、做过几次、最近几件具体是什么。**不评价、不安排**。
 *
 * @param {ReturnType<ReturnType<typeof createExperienceStore>['summary']>} summary
 * @param {Date} [now]
 * @returns {string} 空串 = 这几天什么都没记，不占提示词
 */
export function formatRecentDays(summary, now = new Date()) {
  if (!summary || summary.total === 0) return '';
  const lines = ['【你最近的日子】（你自己过的，不是任务）'];

  const parts = summary.byKind
    .map(([kind, count]) => `${KIND_LABELS[kind] ?? '做点什么'} ${count} ${KIND_UNITS[kind] ?? '次'}`)
    .slice(0, 4);
  if (parts.length > 0) lines.push(`- 这 ${summary.days} 天：${parts.join('，')}`);

  // 具体的几件：只有计数她等于没什么可想的
  if (Array.isArray(summary.recent) && summary.recent.length > 0) {
    lines.push('- 最近几件：');
    for (const row of summary.recent.slice(0, 3)) {
      lines.push(`  · ${formatExperienceLine(row, { detailMax: 40 })}`);
    }
  }

  if (summary.last) {
    const at = new Date(summary.last.at);
    const ago = Math.max(0, Math.round((now.getTime() - at.getTime()) / 3_600_000));
    const when = ago < 1 ? '刚刚' : ago < 24 ? `${ago} 小时前` : `${Math.round(ago / 24)} 天前`;
    lines.push(`- 最近一次是 ${when}`);
  }

  // 习惯：反复出现的模式（不是任务，只是「你最近总…」）
  if (Array.isArray(summary.habits) && summary.habits.length > 0) {
    for (const habit of summary.habits.slice(0, 2)) lines.push(`- ${habit}`);
  }

  // 当下的兴致：今天已经做了几次（只陈述，不命令她换）
  const sated = Array.isArray(summary.today) ? summary.today.find(([, count]) => count >= 3) : null;
  if (sated) lines.push(`- 今天「${sated[0]}」已经 ${sated[1]} 次了`);

  return lines.join('\n');
}

/**
 * 周末的一句「这周快过完了，想不想写两句」。
 *
 * 不是任务：写不写、写多少都由她；只给入口和素材（这周做过什么）。
 * 没有经历就不问（没什么可回看的，别硬让她复盘）。
 *
 * @param {ReturnType<ReturnType<typeof createExperienceStore>['summary']>} summary
 * @param {{ memoryWritable?: boolean }} [options] 写记忆没开时别提「记成想法」，免得她试了才发现记不了
 * @returns {string}
 */
export function formatWeeklyNudge(summary, options = {}) {
  if (!summary || summary.total === 0) return '';

  const parts = summary.byKind
    .slice(0, 3)
    .map(([kind, count]) => `${KIND_LABELS[kind] ?? '做点什么'} ${count} ${KIND_UNITS[kind] ?? '次'}`);
  const lines = ['（这周快过完了。'];
  if (parts.length > 0) lines.push(`- 这 ${summary.days} 天：${parts.join('，')}`);
  const habit = Array.isArray(summary.habits) ? summary.habits[0] : '';
  if (habit) lines.push(`- ${habit}`);
  lines.push('- 想不想在你自己本子上写两句「这周我…」？不想写就接着待着，没人规定要复盘');
  if (options.memoryWritable !== false) {
    lines.push('- 如果有一件事你越来越确定，也可以记成「我的想法」');
  }
  lines.push('）');
  return lines.join('\n');
}

/** 供测试 / 排查：某天的经历条数 */
export function countOn(dir, date) {
  const file = path.join(dir, `${monthKey(date)}.jsonl`);
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim() && line.includes(`"${dayKey(date)}`)).length;
  } catch {
    return 0;
  }
}

/**
 * 玩手机 / 玩游戏的喜好默认涨幅：**很小很小**（橘子 20261106 定）。
 *
 * 1 = 别的行为信号一天加的量；这里只加五分之一，而且一天最多一次。
 * 分数到 1 才算「喜欢」，0.x 只是「有点意思」——所以连着玩五天才算喜欢上。
 * 理由：不能让她「玩过几次」就变成「只会玩手机 / 只会玩游戏」。
 */
export const PLAY_PREF_STEP = 0.2;

/**
 * 一条经历该给喜好档案什么信号（没有就 null）。
 *
 * 「做过的事」到「喜欢」要慢：写日记 / 翻资料 / 看一眼 / 发呆这些本来就零星，
 * 一天 +1 也够慢；**玩手机和三个游戏天天都能做**，所以单独给一个很小的步长。
 *
 * @param {Experience} row
 * @param {number} [playStep] 玩手机 / 玩游戏的步长（默认 0.2）
 * @returns {{ key:string, kind:'activity'|'game'|'topic', step?:number } | null}
 */
export function preferenceSignalOf(row, playStep = PLAY_PREF_STEP) {
  const kind = String(row?.kind ?? '');
  const title = String(row?.title ?? '').trim();
  const step = Number(playStep);

  switch (kind) {
    case 'write':
      return { key: '写日记', kind: 'activity' };
    case 'read':
      return { key: '翻资料', kind: 'activity' };
    case 'peek':
      return { key: '看一眼你', kind: 'activity' };
    case 'idle':
      return { key: '发呆', kind: 'activity' };
    case 'game':
      return title ? { key: title, kind: 'game' } : null;
    case 'watch':
      return title ? { key: title, kind: 'topic' } : null;
    /* 玩手机 / 玩我的世界 / 星露谷 / 杀戮尖塔：一天最多一次，一次只加一点点 */
    case 'phone':
      return { key: '玩手机', kind: 'activity', step: Number.isFinite(step) ? step : PLAY_PREF_STEP };
    case 'mc':
      return { key: '我的世界', kind: 'game', step: Number.isFinite(step) ? step : PLAY_PREF_STEP };
    case 'stardew':
      return { key: '星露谷', kind: 'game', step: Number.isFinite(step) ? step : PLAY_PREF_STEP };
    case 'spire':
      return { key: '杀戮尖塔', kind: 'game', step: Number.isFinite(step) ? step : PLAY_PREF_STEP };
    default:
      return null;
  }
}

