// @ts-check
/**
 * 最小视图：「这周她厚了没有」（等价搬自旧栈 `src/insight/week.ts`）
 *
 * 回答 4 个问题：
 *   1. 这周她**主动**做了什么（不是被派活）？
 *   2. 她**拒绝**了几次（选择权真的用了没）？
 *   3. 情绪怎么走的？
 *   4. 记忆里长出了什么新东西（新看法 / 观点演化）？
 *
 * 只读、离线跑：**不注册工具、不进她的上下文**——这是给橘子看「她这周有没有变厚」的，
 * 不是又给她加一个要维护的指标。
 *
 * 与旧栈的差别只有一处：**数据源在外面取好再传进来**（纯函数），
 * 这样断库 / 没 trace 的时候，报告还能照实说「看不到」，而不是整个脚本崩掉。
 */

const DAY_MS = 86_400_000;

/** 一次最多看多少条消息找「拒绝」样本（一周约 900 条她的回复，2000 留足余量） */
export const MESSAGE_SCAN = 2_000;
/** 一次最多算多少条记忆为「本周新增」 */
export const MEMORY_SCAN = 1_000;

/**
 * 「拒绝 / 推活」的近似口径（**看样例自己判断，不要当成精确计数**）。
 *
 * 提示词层面的拒绝没有落库（是她自己说的话，不是代码分支），只能从回复里找话术。
 * 实测（20261027，近 7 天 293 条短回复）：口径放宽到句中会误中「不会又是让我干活的吧」
 * 「还会不会点重复」「不会再堵」这类；只认开头又会漏掉「教程这个我真不会找呀」。
 * 所以取折中：**≤60 字的短回复 + 含拒绝词**（4 条里 1 条是真拒绝），
 * 报出来的是「候选」，样例附在后面让人自己看。
 */
export const REFUSAL_PATTERN = /(不会|不帮|不弄|没空|懒得)(找|帮|弄|教|做|写|干|改)/;

/** 超过这个长度的就不算「一句话拒绝」 */
export const REFUSAL_MAX_CHARS = 60;

export const TYPE_LABELS = {
  profile: '身份',
  preference: '偏好',
  fact: '事实',
  plan: '计划',
  event: '事件',
  followup: '待跟进',
  opinion: '看法',
};

/** 「10月21日」 */
export function dayLabel(date) {
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/** 本地时区的 YYYY-MM-DD；给了 tz（如 `Asia/Shanghai`）就按那个时区算 */
export function dayKey(date, tz) {
  const d = date instanceof Date ? date : new Date(date);
  if (tz) {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    } catch {
      // 时区名不合法就当没填
    }
  }
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/**
 * 这条回复像不像拒绝（近似）
 *
 * 收紧过一次（20261103）：旧口径会误中「不会又是让我干活的吧」「还会不会点重复」「不会再堵」这类——
 * 它们只是**提到**否定词，不是在拒绝。所以先排掉「会不会 / 还会 / 不会再 / 不会是」这几种句式。
 */
export function looksLikeRefusal(text) {
  const body = String(text ?? '').trim();
  if (!body || body.length > REFUSAL_MAX_CHARS) return false;
  if (/(会不会|还会|不会再|不会是|不会吧)/.test(body)) return false;
  return REFUSAL_PATTERN.test(body);
}

/**
 * 汇总一周。所有数据源都从外面传进来（取不到就传 null）。
 *
 * @param {{ now?:Date, days?:number, tz?:string, traceDocs?:any[]|null, messages?:any[]|null, messagesTruncated?:boolean, memories?:any[]|null, moodState?:any|null, moodSnapshots?:any[]|null }} input
 */
export function buildWeekView(input) {
  const now = input.now ?? new Date();
  const days = Math.max(1, input.days ?? 7);
  const since = new Date(now.getTime() - days * DAY_MS);
  const tz = input.tz;

  // ① 她自己起的轮次
  /** @type {{available:boolean, total:number, selfInitiated:number, internal:number, byDay:any[]}} */
  const turns = { available: Boolean(input.traceDocs), total: 0, selfInitiated: 0, internal: 0, byDay: [] };
  if (input.traceDocs) {
    /** @type {Map<string, {self:number, total:number}>} */
    const map = new Map();
    for (const doc of input.traceDocs) {
      const at = doc.ts instanceof Date ? doc.ts : new Date(doc.ts);
      if (Number.isNaN(at.getTime())) continue;
      // 不信任调用方：窗外的一律不算（旧栈靠 trace.range 过滤，这里自己兜一层）
      if (at < since || at > now) continue;
      turns.total += 1;
      if (doc.selfInitiated) turns.selfInitiated += 1;
      if (doc.internal) turns.internal += 1;

      const key = dayKey(at, tz);
      const bucket = map.get(key) ?? { self: 0, total: 0 };
      bucket.total += 1;
      if (doc.selfInitiated) bucket.self += 1;
      map.set(key, bucket);
    }
    turns.byDay = [...map.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, value]) => ({ day, ...value }));
  }

  // ② 拒绝（近似）
  /** @type {{count:number, samples:string[], truncated:boolean}} */
  const refusals = { count: 0, samples: [], truncated: Boolean(input.messagesTruncated) };
  if (Array.isArray(input.messages)) {
    const replies = input.messages.filter(
      (item) =>
        item?.role === 'assistant' &&
        String(item.content ?? '').trim().length > 0 &&
        looksLikeRefusal(item.content),
    );
    refusals.count = replies.length;
    refusals.samples = replies
      .slice(0, 3)
      .map((item) => `[${dayLabel(new Date(item.createdAt))}] ${String(item.content ?? '').replace(/\s+/g, ' ').slice(0, 60)}`);
  }

  // ③ 心情
  /** @type {any} */
  const mood = { available: false };
  const state = input.moodState;
  if (state && typeof state.energy === 'number') {
    mood.available = true;
    mood.energy = state.energy;
    if (typeof state.valence === 'number') mood.valence = state.valence;
    if (typeof state.sulk === 'number') mood.sulk = state.sulk;
    if (typeof state.distress === 'number') mood.distress = state.distress;

    const snapshots = (input.moodSnapshots ?? []).filter((item) => typeof item?.energy === 'number');
    if (snapshots.length > 0) {
      const values = snapshots.map((item) => item.energy);
      mood.trend = {
        first: values[0],
        last: values[values.length - 1],
        low: Math.min(...values),
        high: Math.max(...values),
        samples: values.length,
      };
    }
  }

  // ④ 记忆新增
  /** @type {{total:number, byType:any[], opinions:string[], evolved:number}} */
  const memories = { total: 0, byType: [], opinions: [], evolved: 0 };
  if (Array.isArray(input.memories)) {
    const fresh = input.memories;
    memories.total = fresh.length;
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const item of fresh) counts.set(String(item.type ?? ''), (counts.get(String(item.type ?? '')) ?? 0) + 1);
    memories.byType = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([type, count]) => ({ type, count }));

    memories.opinions = fresh
      .filter((item) => item.type === 'opinion')
      .slice(-3)
      .map((item) => String(item.content ?? '').replace(/\s+/g, ' ').slice(0, 80));
    memories.evolved = fresh.filter((item) => (item.history?.length ?? 0) > 0).length;
  }

  return { since, until: now, turns, refusals, mood, memories };
}

/** 渲染成人话（给橘子看） */
export function renderWeekView(view) {
  /** @type {string[]} */
  const lines = [`【这周她厚了没有】${dayLabel(view.since)} ~ ${dayLabel(view.until)}`];

  if (view.turns.available) {
    const days = view.turns.byDay
      .filter((/** @type {any} */ item) => item.self > 0)
      .map((/** @type {any} */ item) => {
        const [, month, day] = String(item.day).split('-');
        return `${Number(month)}/${Number(day)} ${item.self} 轮`;
      })
      .join('、');
    lines.push(
      '',
      `1. 她自己起的：${view.turns.selfInitiated} 轮（总 ${view.turns.total} 轮，内部触发 ${view.turns.internal}）`,
      days ? `   分布：${days}` : '   分布：这周她没自己起过轮次',
    );
  } else {
    lines.push('', '1. 她自己起的：看不到（没有 trace 记录）');
  }

  lines.push('', `2. 拒绝 / 推活（近似口径，含少量误判）：${view.refusals.count} 条候选`);
  for (const sample of view.refusals.samples) lines.push(`   - ${sample}`);
  if (view.refusals.truncated) {
    lines.push(`   （这段时间消息超过 ${MESSAGE_SCAN} 条，只看了最近的，拒绝数可能偏少）`);
  }

  if (view.mood.available) {
    const parts = [`活力 ${Math.round(view.mood.energy ?? 0)}`];
    if (view.mood.valence !== undefined) parts.push(`心情 ${view.mood.valence >= 0 ? '+' : ''}${Math.round(view.mood.valence)}`);
    if (view.mood.sulk) parts.push(`闷气 ${Math.round(view.mood.sulk)}`);
    if (view.mood.distress) parts.push(`难受 ${Math.round(view.mood.distress)}`);
    lines.push('', `3. 心情：${parts.join(' / ')}`);
    if (view.mood.trend) {
      const t = view.mood.trend;
      lines.push(
        `   本周快照 ${t.samples} 条：${Math.round(t.first)} → ${Math.round(t.last)}（最低 ${Math.round(t.low)} / 最高 ${Math.round(t.high)}）`,
      );
    } else {
      lines.push('   （这是第一条快照，跑几周后能看出走势）');
    }
  } else {
    lines.push('', '3. 心情：看不到（mood 文件不存在 / 心情没开）');
  }

  const typeText = view.memories.byType
    .map((/** @type {any} */ item) => `${TYPE_LABELS[item.type] ?? item.type} ${item.count}`)
    .join(' / ');
  lines.push('', `4. 记忆新增：${view.memories.total} 条${typeText ? `（${typeText}）` : ''}`);
  if (view.memories.evolved > 0) {
    lines.push(`   其中 ${view.memories.evolved} 条是「以前 → 现在」的演化`);
  }
  for (const opinion of view.memories.opinions) lines.push(`   - 新看法：${opinion}`);

  return lines.join('\n');
}