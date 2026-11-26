// @ts-check
/** 时间戳转 ISO；坏值不抛错，返回空串（面板里显示成「时间不详」） */
function safeIso(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}
// @ts-check
/**
 * 读她「攒下来的东西」给面板看：知识库 / 日记 / 待办 / 账本 / 能力 / 喜好。
 *
 * 只读，不写——面板这一版是「看得见、查得到」，改/删还是让她自己用工具做
 * （她手里有 kb_update / kb_delete / todo_done / todo_drop）。
 *
 * 所有路径都过 `safeJoin`，防 `../` 越界。
 */
import fs from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { yuanOf } from '../../xi-cost/lib/cost.js';

/**
 * 支持的数据视图。**前端导航就按这个渲染**。
 *
 * 以后加新数据源只改两处：
 *   1. 这里加一条 {kind, label, hint}
 *   2. `readData` 的 switch 加一个 case（外加一个读文件的函数）
 * 前端不用动——`/xi/data?kind=list` 会把这张表原样返回。
 */
export const DATA_KINDS = [
  { kind: 'knowledge', label: '知识库', hint: '她学过、记下的东西' },
  { kind: 'self', label: '她的时间', hint: '她自己待着的时候' },
  { kind: 'journal', label: '日记', hint: '她自己写的' },
  { kind: 'todo', label: '待办', hint: '她惦记着的事' },
  { kind: 'money', label: '账本', hint: '她的零花和流水' },
  { kind: 'preferences', label: '喜好', hint: '她攒下来的印象' },
  { kind: 'capabilities', label: '能力', hint: '她会什么' },
  { kind: 'errors', label: '错误', hint: '出错记录（已脱敏）' },
  { kind: 'backups', label: '备份', hint: '只备不可再生的' },
  { kind: 'cost', label: '用量', hint: 'token 和花费' },
];

/** 拼路径并确保没跑出根目录 */
export function safeJoin(root, rel) {
  const full = resolve(root, String(rel ?? ''));
  const diff = relative(root, full);
  if (diff.startsWith('..') || isAbsolute(diff)) throw new Error('非法路径');
  return full;
}

const readText = async (file) => {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return '';
  }
};

const readJson = async (file, fallback) => {
  try {
    return JSON.parse(await readText(file));
  } catch {
    return fallback;
  }
};

/** 读 jsonl（坏行跳过） */
const readJsonl = async (file) => {
  const raw = await readText(file);
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
};

/** 递归列 md（跳过 `_history` / `_trash` / 隐藏目录） */
async function listMarkdown(dir, prefix = '') {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('_') || e.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      out.push(...(await listMarkdown(join(dir, e.name), rel)));
      continue;
    }
    if (!e.name.endsWith('.md')) continue;
    let size = 0;
    let mtime = 0;
    try {
      const st = await fs.stat(join(dir, e.name));
      size = st.size;
      mtime = st.mtimeMs;
    } catch {
      /* 忽略 */
    }
    out.push({
      rel,
      title: e.name.replace(/\.md$/, ''),
      category: prefix || '',
      size,
      mtime,
    });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 知识库：每个子目录一个库 */
export async function readKnowledge(dataRoot) {
  const root = join(dataRoot, 'knowledge');
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return { kbs: [] };
  }

  const kbs = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('_')) continue;
    const dir = join(root, e.name);
    const meta = await readJson(join(dir, '_kb.json'), {});
    const files = await listMarkdown(dir);
    kbs.push({ name: e.name, desc: meta.desc ?? '', files });
  }
  return { kbs };
}

/** 读某一篇的全文 */
export async function readKnowledgeFile(dataRoot, kb, rel) {
  const base = safeJoin(join(dataRoot, 'knowledge'), kb);
  const full = safeJoin(base, rel);
  const text = await readText(full);
  if (!text) throw new Error('没找到这篇');
  return { kb, rel, text };
}

/**
 * 「她的时间」：她自己待着的那段时间的时间线（只读）。
 * 读 `data/self/YYYY-MM.jsonl`，倒序。私事不进这里（时间线只有「做了什么」，不含私事内容）。
 *
 * @param {string} dataRoot
 * @param {number} [limit]
 */
export async function readSelfTimeline(dataRoot, limit = 200) {
  const dir = join(dataRoot, 'self');
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return { entries: [] };
  }

  const rows = [];
  for (const f of files) {
    for (const row of await readJsonl(join(dir, f))) {
      if (!row || !row.at) continue;
      rows.push({
        /*
         * 20261105 23:24（橘子截图「她的时间」面板报「读取出错：Invalid time value」）：
         * 老行里 `at` 可能是 0 / 空 / 乱值，`new Date(...).toISOString()` 会直接抛
         * RangeError，整页就废了。坏掉的只是这一行的时间，不该牵连整个面板。
         */
        at: safeIso(row.at),
        kind: String(row.kind ?? ''),
        seg: String(row.seg ?? ''),
        what: String(row.what ?? row.note ?? ''),
        by: String(row.by ?? ''),
        how: String(row.how ?? ''),
      });
    }
  }
  rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return { entries: rows.slice(0, limit) };
}

/** 日记：按月分片，倒序 */
export async function readJournal(dataRoot, limit = 100) {
  const dir = join(dataRoot, 'journal');
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith('.jsonl')).sort().reverse();
  } catch {
    return { entries: [] };
  }

  const entries = [];
  for (const f of files) {
    const rows = await readJsonl(join(dir, f));
    for (const row of rows) {
      // 标了私事的不进他的界面（设计 10：「不进 UI、不进他的会话、不参与自动召回」）
      if (row?.private === true) continue;
      entries.push({
        // 字段是 time / content / mood（不是 at / text）
        time: row.time ?? '',
        content: String(row.content ?? ''),
        mood: String(row.mood ?? ''),
      });
    }
    if (entries.length >= limit) break;
  }
  entries.sort((a, b) => String(b.time).localeCompare(String(a.time)));
  return { entries: entries.slice(0, limit) };
}

/** 待办：兼容 {items} / {todos} / 数组 三种存法 */
export async function readTodo(dataRoot) {
  const raw = await readJson(join(dataRoot, 'todo.json'), null);
  if (!raw) return { open: [], done: [] };

  const list = Array.isArray(raw) ? raw : raw.items ?? raw.todos ?? [];
  const open = [];
  const done = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const row = {
      id: String(item.id ?? ''),
      title: String(item.title ?? item.text ?? ''),
      dueAt: Number(item.dueAt ?? 0) || null,
      createdAt: Number(item.createdAt ?? 0) || null,
      doneAt: Number(item.doneAt ?? 0) || null,
    };
    if (!row.title) continue;
    (row.doneAt ? done : open).push(row);
  }
  return { open, done };
}

/** 账本：余额 / 周零花 / 目标 / 流水 */
export async function readMoney(dataRoot) {
  const dir = join(dataRoot, 'money');
  const state = await readJson(join(dir, 'state.json'), {});
  const ledger = await readJsonl(join(dir, 'ledger.jsonl'));
  return {
    balanceFen: Number(state.balanceFen ?? 0),
    totalAllowanceFen: Number(state.totalAllowanceFen ?? 0),
    allowanceWeek: String(state.allowanceWeek ?? ''),
    goal: state.goal ?? null,
    ledger: ledger.slice(-50).reverse(),
  };
}

/** 能力时间线：读时算（enabled 加、disabled 删） */
export async function readCapabilities(dataRoot) {
  const rows = await readJsonl(join(dataRoot, 'capabilities', 'timeline.jsonl'));
  const map = new Map();
  const history = [];
  for (const row of rows) {
    const ability = String(row?.ability ?? '');
    if (!ability) continue;
    if (row.kind === 'disabled') map.delete(ability);
    else map.set(ability, { ability, module: String(row.module ?? '其他'), at: String(row.at ?? '') });
    history.push({ at: String(row.at ?? ''), kind: String(row.kind ?? ''), ability });
  }
  return {
    abilities: [...map.values()].sort((a, b) => String(a.module).localeCompare(String(b.module))),
    history: history.slice(-30).reverse(),
  };
}

/** 喜好：按分类分组，分高的在前 */
export async function readPreferences(dataRoot) {
  const dir = join(dataRoot, 'preferences');
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
  } catch {
    return { items: [] };
  }
  /** 可能是 prefs.json / preferences.json / 其他名字，取第一个能解析的 */
  for (const f of files) {
    const raw = await readJson(join(dir, f), null);
    if (!raw) continue;
    const list = Array.isArray(raw) ? raw : raw.items ?? raw.entries ?? [];
    const items = list
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        key: String(x.key ?? ''),
        kind: String(x.kind ?? 'topic'),
        score: Number(x.score ?? 0),
        updatedAt: Number(x.updatedAt ?? 0) || null,
      }))
      .filter((x) => x.key)
      .sort((a, b) => b.score - a.score);
    return { items };
  }
  return { items: [] };
}

/** 错误记录：按月分片，倒序，按 component / event 汇总 */
export async function readErrors(dataRoot, limit = 50) {
  const dir = join(dataRoot, 'errors');
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith('.jsonl')).sort().reverse();
  } catch {
    return { entries: [], byComponent: [], byEvent: [], total: 0 };
  }

  const all = [];
  for (const f of files) {
    all.push(...(await readJsonl(join(dir, f))));
  }

  const comps = new Map();
  const events = new Map();
  for (const row of all) {
    const c = String(row.component ?? '其他');
    const e = String(row.event ?? '其他');
    comps.set(c, (comps.get(c) ?? 0) + (Number(row.count) || 1));
    events.set(e, (events.get(e) ?? 0) + (Number(row.count) || 1));
  }

  const entries = all
    .slice(-limit)
    .reverse()
    .map((row) => ({
      ts: String(row.ts ?? ''),
      level: String(row.level ?? 'error'),
      component: String(row.component ?? ''),
      event: String(row.event ?? ''),
      message: String(row.message ?? '').slice(0, 300),
      errorName: String(row.errorName ?? ''),
      count: Number(row.count) || 1,
    }));

  const toSorted = (map) =>
    [...map.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);

  return { entries, byComponent: toSorted(comps), byEvent: toSorted(events), total: all.length };
}

/** 备份列表：每个目录是一份备份，看有哪些类别、多大 */
export async function readBackups(dataRoot) {
  const dir = join(dataRoot, 'backups');
  let names = [];
  try {
    names = (await fs.readdir(dir)).sort().reverse();
  } catch {
    return { items: [] };
  }

  const items = [];
  for (const name of names) {
    const full = join(dir, name);
    let isDir = false;
    try {
      isDir = (await fs.stat(full)).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;

    let parts = [];
    let size = 0;
    const walk = async (d) => {
      let entries = [];
      try {
        entries = await fs.readdir(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else {
          try {
            size += (await fs.stat(p)).size;
          } catch {
            /* 忽略 */
          }
        }
      }
    };
    try {
      parts = (await fs.readdir(full, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      /* 忽略 */
    }
    await walk(full);
    items.push({ name, parts, size });
  }
  return { items };
}

/** 用量：今天 / 最近 7 天 / 按天 */
export async function readCost(dataRoot) {
  const rows = await readJsonl(join(dataRoot, 'cost', 'usage.jsonl'));
  const sum = { yuan: 0, uncached: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const byDay = new Map();
  const now = Date.now();

  for (const row of rows) {
    // 按流水自己的时间重算（峰谷价）；老流水里存的 yuan 是旧单价，不能直接加
    const yuan = yuanOf(row, Number(row.at ?? now));
    sum.yuan += yuan;
    sum.uncached += Number(row.uncached ?? 0);
    sum.output += Number(row.output ?? 0);
    sum.cacheRead += Number(row.cacheRead ?? 0);
    sum.cacheWrite += Number(row.cacheWrite ?? 0);

    const day = String(row.day ?? '');
    if (!day) continue;
    const b = byDay.get(day) ?? { day, yuan: 0, tokens: 0 };
    b.yuan += yuan;
    b.tokens += Number(row.uncached ?? 0) + Number(row.output ?? 0) + Number(row.cacheRead ?? 0);
    byDay.set(day, b);
  }

  const input = sum.uncached + sum.cacheRead;
  return {
    ...sum,
    total: rows.length,
    hitRate: input > 0 ? sum.cacheRead / input : 0,
    byDay: [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, 14),
  };
}

/**
 * 统一入口。
 * @param {string} kind knowledge|journal|todo|money|capabilities|preferences|errors|backups|cost
 * @param {{dataRoot: string, limit?: number, kb?: string, rel?: string}} options
 */
export async function readData(kind, options) {
  // 用 DATA_KINDS 校验：list 里的每一条都必须在 switch 里有对应实现（单测会查）
  if (!DATA_KINDS.some((k) => k.kind === kind)) {
    throw new Error(`未知的数据类型：${kind}`);
  }
  const { dataRoot } = options;
  switch (kind) {
    case 'knowledge':
      return readKnowledge(dataRoot);
    case 'journal':
      return readJournal(dataRoot, options.limit ?? 100);
    case 'self':
      return readSelfTimeline(dataRoot, options.limit ?? 200);
    case 'todo':
      return readTodo(dataRoot);
    case 'money':
      return readMoney(dataRoot);
    case 'capabilities':
      return readCapabilities(dataRoot);
    case 'preferences':
      return readPreferences(dataRoot);
    case 'errors':
      return readErrors(dataRoot, options.limit ?? 50);
    case 'backups':
      return readBackups(dataRoot);
    case 'cost':
      return readCost(dataRoot);
    default:
      throw new Error(`未知的数据类型：${kind}`);
  }
}

