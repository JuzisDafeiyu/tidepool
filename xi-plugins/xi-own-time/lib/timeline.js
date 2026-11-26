// @ts-check
/**
 * 她的时间线（`data/self/YYYY-MM.jsonl`，只追加）
 *
 * 设计见 `md/migrate/空闲时间/空闲时间.md` 第 4.1 节。
 * 三件事：**记下来**（append）、**读得回去**（readMonth / recent）、**说得出口**
 * （renderForPrompt：按段聚合，别把上百条原始事件糊进上下文）。
 *
 * 会话分隔：`seg`（如 20261103-1520）。跨零点归**开始那天**——由调用方传同一个 seg。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const pad = (n) => String(n).padStart(2, '0');

/** 段 id：开始那天的日期 + 开始时刻 */
export function segIdOf(at = new Date()) {
  const d = new Date(at);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** 月份文件 */
export function monthFileOf(at = new Date()) {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}.jsonl`;
}

/** 本地时刻 HH:MM */
function hhmm(at) {
  const d = new Date(at);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * @param {{dir: string, logger?: any, now?: () => number}} opts
 */
export function createTimeline(opts) {
  const { dir, logger } = opts;
  const now = opts.now ?? Date.now;

  const fileOf = (at) => path.join(dir, monthFileOf(new Date(at)));

  async function append(event) {
    const at = Number(event?.at ?? now());
    const row = { at: new Date(at).toISOString(), ...event, atMs: at };
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.appendFile(fileOf(at), `${JSON.stringify(row)}\n`, 'utf8');
      return row;
    } catch (error) {
      // 记不下来也不能影响她做事；但要留一句（不装作记下了）
      logger?.warn?.(`时间线写不进去：${String(error)}`);
      return null;
    }
  }

  async function readMonth(ym) {
    const file = path.join(dir, `${ym}.jsonl`);
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      logger?.warn?.(`时间线读不出来：${String(error)}`);
      return [];
    }
    const out = [];
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      try {
        out.push(JSON.parse(text));
      } catch {
        // 坏行跳过，不因为一行坏掉整月
      }
    }
    return out;
  }

  /**
   * 最近几天（含今天），按时间正序。
   *
   * 20261106 修：原来是「每过一天就把那个月份文件整读一遍」——同一个月被读 N 次，
   * 记录也跟着重复 N 倍；`groupBySeg` 把重复的段并掉，所以之前没暴露出来。
   * 现在先按月份集合读一次，再按日期范围过滤（交给 readDays）。
   */
  async function recent(days = 2) {
    const span = Math.max(1, Math.min(3650, Number(days) || 2));
    const today = new Date(now());
    const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (span - 1));
    const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return readDays(fmt(from), fmt(today));
  }

  /** 本地日期键 `YYYY-MM-DD` */
  function dayOf(event) {
    const at = Number(event?.atMs ?? Date.parse(String(event?.at ?? '')) ?? 0);
    const d = new Date(Number.isFinite(at) ? at : now());
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /**
   * 按本地日期取记录（含两端）。
   *
   * 为什么要单独一个：`recent(days)` 只够「最近几天」，而她问得出「上个月三号我在干嘛」。
   * 跨月要读两个月份文件，所以先按天集合出月份，再逐月读、按时间过滤。
   *
   * @param {string} from `YYYY-MM-DD`
   * @param {string} to `YYYY-MM-DD`
   */
  async function readDays(from, to) {
    const start = new Date(`${from}T00:00:00`);
    const end = new Date(`${to}T23:59:59.999`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return [];
    if (start > end) return [];
    const months = new Set();
    const cursor = new Date(start.getTime());
    while (cursor <= end) {
      months.add(`${cursor.getFullYear()}-${pad(cursor.getMonth() + 1)}`);
      cursor.setDate(cursor.getDate() + 1);
    }
    const out = [];
    for (const ym of months) {
      for (const row of await readMonth(ym)) {
        const at = Number(row?.atMs ?? Date.parse(String(row?.at ?? '')) ?? 0);
        if (!Number.isFinite(at) || at < start.getTime() || at > end.getTime()) continue;
        out.push(row);
      }
    }
    return out.sort((a, b) => Number(a.atMs ?? 0) - Number(b.atMs ?? 0));
  }

  /**
   * 按内容找是哪天：在最近 `days` 天里做子串匹配（做了什么 / 想了什么 / 开段原因 / 怎么结束的）。
   * 中文关键词短、又没有分词器，子串比模糊匹配可靠；真要模糊的，她自己会用 `my_days` 翻日记。
   *
   * @param {string} query
   * @param {number} [days]
   */
  async function search(query, days = 30) {
    const needle = String(query ?? '').trim().toLowerCase();
    if (!needle) return [];
    const span = Math.max(1, Math.min(3650, Number(days) || 30));
    const events = await recent(span);
    return events.filter((event) => {
      const hay = [event?.what, event?.why, event?.note, event?.how]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(needle);
    });
  }

  /** 按段聚合：一段里她做了什么、想了什么、怎么结束的 */
  function groupBySeg(events) {
    /** @type {Map<string, any>} */
    const segs = new Map();
    for (const event of events) {
      const key = String(event?.seg ?? '');
      if (!key) continue;
      const seg = segs.get(key) ?? { seg: key, start: null, end: null, did: [], thought: [], how: null, interrupted: null };
      if (event.kind === 'start') seg.start = event;
      else if (event.kind === 'did') seg.did.push(event.what);
      else if (event.kind === 'thought') seg.thought.push(event.what);
      else if (event.kind === 'interrupted') seg.interrupted = event;
      else if (event.kind === 'end') {
        seg.end = event;
        seg.how = event.how ?? null;
      }
      segs.set(key, seg);
    }
    return [...segs.values()].sort((a, b) => String(a.seg).localeCompare(String(b.seg)));
  }

  /**
   * 给她看的摘要（**她的过去，不是清单**）。
   * @param {{days?: number, maxChars?: number}} [o]
   */
  async function renderForPrompt(o = {}) {
    const days = Number(o.days ?? 2);
    const maxChars = Number(o.maxChars ?? 600);
    const events = await recent(days);
    const segs = groupBySeg(events).slice(-4);
    if (segs.length === 0) return '';

    const lines = [];
    for (const seg of segs) {
      const from = seg.start ? hhmm(seg.start.at) : '?';
      const to = seg.end ? hhmm(seg.end.at) : null;
      const what = seg.did.length > 0 ? seg.did.slice(0, 2).join('；') : '什么也没干';
      const tail = seg.how ? `（${seg.how}）` : to ? `（到 ${to}）` : '（还在）';
      lines.push(`- ${from} 起：${what}${tail}`);
      if (seg.thought.length > 0) lines.push(`  那时想着：${seg.thought[0]}`);
    }
    const text = ['你自己最近的时间：', ...lines].join('\n');
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  }

  return { dir, append, readMonth, recent, readDays, search, groupBySeg, renderForPrompt };
}