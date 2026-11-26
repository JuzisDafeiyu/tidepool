// @ts-check
/**
 * 把「命中的几条动作」收成「一件事」（20261106 橘子定）
 *
 * 为什么要收：时间线记的是动作流水（点开、看完、笑了一句），
 * 一次独处能写出五到十条；直接列出来她会像在报流水账，隔天自己也认不出是同一件事。
 * 但只挑「最像的那一条」也不对——同一类事往往散在好几天，会丢。
 *
 * 口径：**按段（seg = 一次独处的起止）收成一条**。
 *   - 命中任一种记录（做了什么 / 想了什么 / 怎么收的工 / 怎么开的一段）都算这一段命中；
 *   - 做过的几句优先展示；只命中「想收工」「收工」这种时，退回该段最后两句，
 *     免得「她记得那天想过收工，却想不起那天干了什么」；
 *   - 段里不相干的事不会因为同段被强行串进来（只留命中的或最后两句）。
 */

const pad = (n) => String(n).padStart(2, '0');

function clock(at) {
  const d = new Date(Number(at) || 0);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function dayOf(at) {
  const d = new Date(Number(at) || 0);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 时间线里的 what 有时是整段回答（她一轮写下来的整段话，带换行）。
 * 收成一句：压平 → 取第一句 → 截断。整段塞进一行会把回忆变成流水账。
 */
export function oneLine(text, max = 80) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const match = flat.match(/^[^。！？!?]+[。！？!?]?/);
  const first = String(match ? match[0] : flat).trim();
  // 第一句太短（「嗯。」这种）就退回整段，别把有用的那句丢掉
  const out = first.length >= 8 ? first : flat;
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

/** 一条事件的稳定键（与 Timeline 里用 atMs + what 对齐） */
function keyOf(row) {
  return `${Number(row?.atMs ?? Date.parse(String(row?.at ?? ''))) || 0}|${String(row?.what ?? '')}`;
}

/**
 * 按段归并命中。
 *
 * @param {any[]} all 这个范围内的全部事件（用来拿段的起止、想法和最后几句）
 * @param {any[]} hits 命中的事件（子集；必须也在这份 all 里）
 * @param {{maxItems?: number, maxSegs?: number, fallbackItems?: number}} [opts]
 * @returns {Array<{seg: string, day: string, from: string, to: string | null, ended: boolean, items: string[], thought: {what: string, why: string} | null}>}
 *          按时间**倒序**（最近的段在前）
 */
export function groupHits(all, hits, opts = {}) {
  const maxItems = Math.max(1, Math.min(6, Number(opts.maxItems) || 3));
  const maxSegs = Math.max(1, Math.min(20, Number(opts.maxSegs) || 8));
  const fallbackItems = Math.max(1, Math.min(4, Number(opts.fallbackItems) || 2));

  const hitKeys = new Set((hits ?? []).map(keyOf));
  const hitSegs = new Set();
  for (const row of hits ?? []) {
    const seg = String(row?.seg ?? '');
    if (seg) hitSegs.add(seg);
  }

  /** @type {Map<string, any>} */
  const segs = new Map();
  for (const row of all ?? []) {
    const seg = String(row?.seg ?? '');
    if (!seg) continue;
    const at = Number(row?.atMs ?? Date.parse(String(row?.at ?? '')) ?? 0);
    const bucket =
      segs.get(seg) ??
      { seg, firstAt: at, startAt: null, endAt: null, ended: false, hitItems: [], allItems: [], thought: null };
    if (Number.isFinite(at)) bucket.firstAt = Math.min(bucket.firstAt, at);
    if (row?.kind === 'start') bucket.startAt = at;
    else if (row?.kind === 'end') {
      bucket.endAt = at;
      bucket.ended = true;
    }
    if (row?.kind === 'thought' && bucket.thought === null) {
      bucket.thought = { what: oneLine(row?.what, 120), why: oneLine(row?.why, 120) };
    }
    if (row?.kind === 'did') {
      const text = oneLine(row?.what);
      if (text && !bucket.allItems.includes(text)) bucket.allItems.push(text);
      if (hitKeys.has(keyOf(row)) && bucket.hitItems.length < maxItems && !bucket.hitItems.includes(text)) {
        bucket.hitItems.push(text);
      }
    }
    segs.set(seg, bucket);
  }

  return [...segs.values()]
    .filter((bucket) => hitSegs.has(bucket.seg))
    .map((bucket) => ({
      ...bucket,
      // 只命中想法 / 收工 / 开段：退回该段最后两句，别让「想收工」变成一句空记忆
      items: bucket.hitItems.length > 0 ? bucket.hitItems : bucket.allItems.slice(-fallbackItems),
    }))
    .filter((bucket) => bucket.items.length > 0)
    .sort((a, b) => Number(b.endAt ?? b.firstAt) - Number(a.endAt ?? a.firstAt))
    .slice(0, maxSegs)
    .map((bucket) => {
      const anchor = Number(bucket.startAt ?? bucket.firstAt) || 0;
      return {
        seg: bucket.seg,
        day: dayOf(anchor),
        from: clock(anchor),
        to: bucket.endAt ? clock(bucket.endAt) : null,
        ended: bucket.ended,
        items: bucket.items,
        thought: bucket.thought,
      };
    });
}

/** 一条段变一行话（她拿去回答时是这个形态） */
export function formatSeg(group) {
  const when = `${group.day} ${group.from} 起${group.to ? `（到 ${group.to}）` : group.ended ? '' : '（还在）'}`;
  const lines = [when];
  for (const item of group.items ?? []) lines.push(`  - ${oneLine(item)}`);
  if (group.thought?.what) {
    const why = String(group.thought.why ?? '').trim();
    lines.push(`  那时想着：${group.thought.what}${why ? ` —— ${why}` : ''}`);
  }
  return lines.join('\n');
}