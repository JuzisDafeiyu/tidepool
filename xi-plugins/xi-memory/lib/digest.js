// @ts-check
/**
 * xi-memory 摘要（digest）纯逻辑层——从旧栈 `src/memory/digest.ts` 逐条移植。
 *
 * 片 1 只搬「不调模型、不碰 DB」的部分：
 *   - 数据模型（DigestFile 六类字段）+ emptyFile
 *   - 本地 JSON 读写（tmp + rename 防半截，ownerId 消毒）
 *   - 段边界（本地时区 AM/PM）、dayKey / monthKey / segmentKeyOf
 *   - 缺口（addGap 合并相邻、subtractGap 抠掉已覆盖区间）
 *   - 挑关键原话（规则打分，不调模型）
 *
 * 不搬：summarize()（调模型）、tick()（补段/卷）、read() 拼注入文本——片 2/3。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';

/** 本地时区 YYYY-MM-DD（与旧栈 core/time.ts dayKey 一致） */
export function dayKey(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function monthKey(date) {
  return dayKey(date).slice(0, 7);
}

export function emptyFile() {
  return {
    cursorAt: null,
    pendingFrom: null,
    segments: [],
    days: [],
    months: [],
    rollups: [],
    gaps: [],
    pendingReinject: [],
  };
}

/** 段保留天数（与 MEMORY_EARLIER_HOURS 168 小时对齐） */
export const SEGMENT_KEEP_DAYS = 7;
/** 月卷保留张数：超过就滚动合并成远期卷 */
export const MONTH_KEEP = 6;
/** 远期卷保留张数：超过就再合并最老两张 */
export const ROLLUP_KEEP = 2;

/** 压成一行并截断（旧栈 clip） */
export function clip(text, max) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`;
}

/** 输入超长时取首 30% + 尾 70%（与旧栈 earlier 同款策略） */
export function fitInput(text, maxChars) {
  const t = String(text);
  if (t.length <= maxChars || maxChars <= 0) return t;
  const headBudget = Math.floor(maxChars * 0.3);
  const tailBudget = maxChars - headBudget;
  return `${t.slice(0, headBudget)}\n…（中间略）…\n${t.slice(-tailBudget)}`;
}

/** 把消息渲染成给摘要模型的文本（旧栈 renderMessages） */
export function renderMessages(messages) {
  return messages
    .map((item) => {
      const fromGroup = /^(?:group:|xi-group-)/.test(String(item.sessionId ?? ''));
      const clock = item.createdAt instanceof Date
        ? item.createdAt.toLocaleString('zh-CN', { hour12: false })
        : String(item.createdAt ?? '');
      const speaker = fromGroup
        ? `${item.meta?.senderName ?? '群友'}`
        : item.role === 'user'
          ? '他'
          : '你';
      const tag = fromGroup ? '（群聊）' : '';
      const content = String(item.content ?? '').replace(/\s+/g, ' ').trim();
      return `[${clock}] ${tag}${speaker}：${content}`;
    })
    .join('\n');
}

/**
 * 交给模型压一段（旧栈 summarize 的纯函数版，模型调用以 callModel 注入便于离线测）。
 * @param {string} content 待摘要文本
 * @param {number} limit 输出字数上限
 * @param {string} prompt 系统提示词（DIGEST_PROMPT）
 * @param {(messages:Array)=>Promise<string>} callModel 返回最终文本（已只收 text-delta）
 * @param {number} inputMaxChars 输入字数上限
 */
export async function summarizeText(content, limit, prompt, callModel, inputMaxChars) {
  const input = fitInput(content, inputMaxChars);
  if (!input.trim()) throw new Error('这段没有可摘要的内容');

  const text = await callModel([
    { role: 'system', content: [{ type: 'text', text: `${prompt}\n\n这次不超过 ${limit} 字。` }] },
    { role: 'user', content: [{ type: 'text', text: input }] },
  ]);

  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) throw new Error('模型返回了空摘要');
  return clip(flat, limit);
}

/** `2026-10-29` + `上午`/`下午` → 段 key `2026-10-29-AM`；格式不对返回 null */
export function segmentKeyOf(date, period) {
  const text = String(date ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const label = String(period ?? '').trim();
  if (label && !/^(上午|下午|am|pm)$/i.test(label)) return null;
  const am = !label || /^(上午|am)$/i.test(label);
  return `${text}-${am ? 'AM' : 'PM'}`;
}

/** 游标所在段的起点与终点（本地时区 00:00-12:00 / 12:00-24:00） */
export function segmentStartsAt(at) {
  const hour = at.getHours();
  const start = new Date(at);
  start.setMinutes(0, 0, 0);
  start.setHours(hour < 12 ? 0 : 12);
  const end = new Date(start);
  end.setHours(start.getHours() + 12, 0, 0, 0);
  return { key: `${dayKey(start)}-${start.getHours() === 0 ? 'AM' : 'PM'}`, start, end };
}

/** 记一条缺口，相邻/重叠合并（避免长期运行碎片化） */
export function addGap(gaps, from, to) {
  if (!gaps) return;
  const start = from.getTime();
  const end = to.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;

  const merged = gaps
    .map((gap) => ({ from: new Date(gap.from).getTime(), to: new Date(gap.to).getTime() }))
    .filter((g) => Number.isFinite(g.from) && Number.isFinite(g.to) && g.to > g.from);
  merged.push({ from: start, to: end });
  merged.sort((x, y) => x.from - y.from);

  const combined = [];
  for (const item of merged) {
    const last = combined[combined.length - 1];
    if (last && item.from <= last.to) last.to = Math.max(last.to, item.to);
    else combined.push({ ...item });
  }

  gaps.length = 0;
  for (const item of combined) {
    gaps.push({ from: new Date(item.from).toISOString(), to: new Date(item.to).toISOString() });
  }
}

/** 摘要成功覆盖 [from, to) → 从缺口里减掉这段 */
export function subtractGap(gaps, from, to) {
  if (!gaps || gaps.length === 0) return;
  const start = from.getTime();
  const end = to.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;

  const next = [];
  for (const gap of gaps) {
    const a = new Date(gap.from).getTime();
    const b = new Date(gap.to).getTime();
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue;
    if (b <= start || a >= end) {
      next.push(gap);
      continue;
    }
    if (a < start) next.push({ from: new Date(a).toISOString(), to: new Date(start).toISOString() });
    if (b > end) next.push({ from: new Date(end).toISOString(), to: new Date(b).toISOString() });
  }
  gaps.length = 0;
  next.sort((x, y) => new Date(x.from).getTime() - new Date(y.from).getTime());
  gaps.push(...next);
}

/** 挑「关键原话」的规则打分（不调模型）：情绪词 +1、日期线索 +1 */
const QUOTE_EMOTION_RE =
  /(开心|难过|喜欢|讨厌|生气|委屈|感动|害怕|担心|期待|失望|惊讶|累|想|爱|烦|哭|笑)/;
const QUOTE_DATE_RE =
  /\d{1,2}[月./]\d{1,2}日?|\d{4}[-/年]\d{1,2}|[周一二三四五六日天][一二三四五六日]?|今天|明天|昨天|星期[一二三四五六日天]/;

function quoteScore(text) {
  let score = 0;
  if (QUOTE_EMOTION_RE.test(text)) score += 1;
  if (QUOTE_DATE_RE.test(text)) score += 1;
  return score;
}

/** 从一段消息里挑 1~3 句关键原话：情绪/日期优先，其次越长信息量越大，单句截 200 字 */
export function pickQuotes(rows, max = 3) {
  const scored = rows
    .map((row) => {
      const text = String(row?.content ?? '').replace(/\s+/g, ' ').trim();
      return { text, score: quoteScore(text) };
    })
    .filter((item) => item.text.length > 0);
  scored.sort((a, b) => b.score - a.score || b.text.length - a.text.length);
  return scored.slice(0, max).map((item) => item.text.slice(0, 200));
}

/** 注入配额（总预算 2500 字，某层没用完的额度顺延给下一层） */
const L1_QUOTA = 900;
const L2_QUOTA = 900;
const L3_QUOTA = 400;
const L4_QUOTA = 300;
/** 各层注入条数与单条截断 */
const L1_COUNT = 6;
const L2_COUNT = 12;
const L3_COUNT = 4;
const L4_COUNT = 2;
const L2_CLIP = 75;
const L3_CLIP = 100;
const L4_CLIP = 150;

/**
 * 拼注入块（旧栈 formatDigest）：L1 段 → L2 日卷 → L3 月卷 → L4 远期卷，
 * 近细远粗，某层没用完的额度顺延给下一层，最后按总预算截断。
 */
export function formatDigest(data, config) {
  if (!data || !config?.enabled) return '';
  const lines = [];
  let remaining = config.maxChars ?? 2500;

  const take = (budget, entries) => {
    let left = Math.min(budget, remaining);
    for (const entry of entries) {
      if (left <= 0) break;
      const line = `${entry.label}：${clip(entry.text, Math.min(entry.clip, left))}`;
      if (!line) continue;
      lines.push(line);
      left -= line.length;
      remaining -= line.length;
    }
  };

  const segments = [...(data.segments ?? [])]
    .sort((a, b) => new Date(b.end).getTime() - new Date(a.end).getTime())
    .slice(0, L1_COUNT)
    .map((item) => {
      const start = new Date(item.start);
      const period = start.getHours() < 12 ? '上午' : '下午';
      return { label: `${dayKey(start)} ${period}`, text: item.text, clip: config.segmentChars ?? 250 };
    });
  take(L1_QUOTA, segments);

  const days = [...(data.days ?? [])]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, L2_COUNT)
    .map((item) => ({ label: item.date, text: item.text, clip: L2_CLIP }));
  take(L2_QUOTA, days);

  const months = [...(data.months ?? [])]
    .sort((a, b) => a.month.localeCompare(b.month))
    .slice(-L3_COUNT)
    .map((item) => ({ label: item.month, text: item.text, clip: L3_CLIP }));
  take(L3_QUOTA, months);

  const rollups = (data.rollups ?? []).slice(-L4_COUNT).map((item) => ({
    label: item.start && item.end ? `${item.start}~${item.end}` : '更早',
    text: item.text,
    clip: L4_CLIP,
  }));
  take(L4_QUOTA, rollups);

  if (lines.length === 0) return '';
  return [
    '【更早的对话·大概】',
    '（这些是更早聊过的事的概要，不是原话；细节记不清就按上面的日期用 history_search 翻当天的原话——它只给 since / until 也行，不用关键词）',
    '（如果这里说的和上面的关系档案 / 长期记忆不一致，以上面的为准——这里只是旧对话的概要。）',
    ...lines,
  ].join('\n');
}

/**
 * 本地 JSON 读写（tmp + rename 防半截；ownerId 带冒号时消毒）。
 * 读失败 / 坏文件都当空文件（摘要可重算，丢了不致命）。
 */
export class DigestStore {
  constructor(dir, logger) {
    this.dir = dir;
    this.logger = logger ?? console;
  }

  pathOf(ownerId) {
    const safe = String(ownerId ?? 'default').replace(/[^\w.-]/g, '_');
    return `${this.dir}/${safe}.json`;
  }

  async load(ownerId) {
    try {
      const parsed = JSON.parse(await readFile(this.pathOf(ownerId), 'utf8'));
      return {
        cursorAt: typeof parsed.cursorAt === 'string' ? parsed.cursorAt : null,
        pendingFrom: typeof parsed.pendingFrom === 'string' ? parsed.pendingFrom : null,
        segments: Array.isArray(parsed.segments) ? parsed.segments : [],
        days: Array.isArray(parsed.days) ? parsed.days : [],
        months: Array.isArray(parsed.months) ? parsed.months : [],
        rollups: Array.isArray(parsed.rollups) ? parsed.rollups : [],
        gaps: Array.isArray(parsed.gaps) ? parsed.gaps : [],
        pendingReinject: Array.isArray(parsed.pendingReinject) ? parsed.pendingReinject : [],
      };
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`摘要文件读不出来，按空文件重建：${error instanceof Error ? error.message : error}`);
      }
      return emptyFile();
    }
  }

  async save(ownerId, data) {
    const file = this.pathOf(ownerId);
    const tmp = `${file}.${process.pid}.tmp`;
    await mkdir(this.dir, { recursive: true });
    await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await rename(tmp, file);
  }
}
