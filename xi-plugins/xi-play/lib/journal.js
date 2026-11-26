// @ts-check
/**
 * 游戏流水（等价搬自旧栈 `src/play/game-journal.ts`，28 号 C1）
 *
 * 「这一段玩了什么」压成一条事实，按天分文件，**永久留着** → 答得出「十天前你在玩什么」。
 *
 * 与另外两层别混（旧栈设计 §3.3.5）：
 *   - **经历层**（`noteExperience`）：她有感觉的那几句，要她自己记 → 记得住「为什么」；
 *   - **续玩进度**（`session.js`）：只留最近一段，重启接上「玩到哪」；
 *   - **本文件**：每段一行、永久 → 答得出「十天前」。
 *
 * 一天一个文件 → 单文件永远只有当天几条；只有被 `play_history` / 开玩注入时才读，不常驻。
 *
 * 20261103 两处与旧栈不同（都是「她的事会记丢/记错」）：
 *   1. 写失败不再静默：留 warn 并返回 `false`，让收工那边知道「这段没落下来」；
 *   2. `renderWhen` 改按**本地日**切（旧栈拿毫秒差 floor，23:59 与次日 00:01 差两分钟会说「昨天」，
 *      跟本文件自己的 `dayKeyOf` 口径也不一致）。
 */
import { appendFile, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** `did` 最多留几条（宁少不多，不许变成流水账） */
const MAX_DID = 5;
/** 单条 `did` 最多多少字 */
const MAX_DID_CHARS = 80;

/** 本地日期键 `YYYYMMDD`（和手机那份一致：按**本地**日切，不按 UTC） */
export function dayKeyOf(at) {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}${month}${day}`;
}

/**
 * 把「这段发生了什么」整理成 `did[]`（纯函数）
 *
 * 取续玩进度的 `events`（她做的有意义的事），再加一句 `lastStep` 收尾——
 * **不是动作日志**，是「人话版这轮干了什么」。
 *
 * @param {readonly string[]} events
 * @param {string} [lastStep]
 */
export function buildDid(events, lastStep) {
  /** @type {string[]} */
  const out = [];
  for (const raw of [...events, ...(lastStep ? [lastStep] : [])]) {
    const text = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_DID_CHARS);
    if (!text || out.includes(text)) continue;
    out.push(text);
    if (out.length >= MAX_DID) break;
  }
  return out;
}

/**
 * `N 天前 / 昨天 / 今天 / 上个月`（按本地日切）
 * @param {number} at
 * @param {number} [now]
 */
export function renderWhen(at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= 0) return '';
  const startOf = (/** @type {number} */ ts) => {
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const days = Math.round((startOf(now) - startOf(at)) / 86_400_000);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.round(days / 30)} 个月前`;
  return `${Math.round(days / 365)} 年前`;
}

/** 游戏名 → 人话（流水里存的是 id，给人看要中文） */
export function gameLabel(game) {
  /** @type {Record<string,string>} */
  const map = {
    minecraft: '我的世界',
    spire: '杀戮尖塔',
    stardew: '星露谷物语',
    // play_history 把手机流水也并进来，渲染时要有个中文名
    phone: '手机',
    // 补录时判不出是哪个游戏的，归这里——不硬套一个游戏名
    game: '游戏',
  };
  return map[game] ?? game;
}

/** 我的世界常见词（补录时按事件文本猜游戏用） */
const MC_WORDS =
  /钻石|铁矿|煤矿|下界|末地|僵尸|苦力怕|火把|镐|小麦|农场|村民|床|挖到|挖了|砍树|合成|熔炉|基地|箱子/;
/** 杀戮尖塔常见词 */
const STS_WORDS = /尖塔|杀戮|第[一二三四五]?层|打牌|出牌|遗物|药水|精英|首领|抽牌|牌组|格挡|能量球/;
/** 星露谷常见词（20261103 补：旧栈漏了这个游戏，会把它归进「游戏」） */
const SDV_WORDS = /星露谷|种地|播种|浇水|收菜|鸡舍|猪圈|矿洞|钓鱼|酿酒|村民|农场|献祭/;

/**
 * 按事件文本猜是哪个游戏——**只给补录用，是猜的**。
 *
 * 经历层只存「她说了什么」，没有游戏字段；判不出就归 `game`（渲染成「游戏」），不硬套。
 * @param {string} said
 */
export function guessGameByWords(said) {
  const text = String(said ?? '');
  if (STS_WORDS.test(text)) return 'spire';
  if (MC_WORDS.test(text)) return 'minecraft';
  if (SDV_WORDS.test(text)) return 'stardew';
  return 'game';
}

/**
 * @param {{ dir?:string, keepDays?:number, logger?:any, now?: () => number }} [options]
 */
export function createGameJournal(options = {}) {
  const log = options.logger ?? { info: () => {}, warn: () => {}, debug: () => {} };
  const now = options.now ?? Date.now;
  let dir = options.dir && String(options.dir).trim() ? String(options.dir).trim() : 'data/play';
  /** 保留天数：`0` = 永久不清理（用户 20261029 要求「这些直接记永久算了」） */
  let keepDays = Number.isFinite(options.keepDays) ? Math.max(0, Math.floor(options.keepDays)) : 0;

  const absoluteDir = () => resolve(process.cwd(), dir);
  const fileOf = (/** @type {string} */ day) => join(absoluteDir(), `game-${day}.jsonl`);
  const indexPath = () => join(absoluteDir(), 'index.json');

  /** 最近 N 天的日键（按本地日往前数，用 setDate，不拿 86400000 累加，免得跨月跨年算错） */
  function recentDays(count) {
    /** @type {string[]} */
    const out = [];
    for (let i = 0; i < count; i += 1) {
      const date = new Date();
      date.setHours(0, 0, 0, 0);
      date.setDate(date.getDate() - i);
      out.push(dayKeyOf(date.getTime()));
    }
    return out;
  }

  /** `from` ~ `to` 之间的每一天（含两端）；guard 防手滑传个十年区间 */
  function dayRange(fromDay, toDay) {
    /** @type {string[]} */
    const out = [];
    const [start, end] = fromDay <= toDay ? [fromDay, toDay] : [toDay, fromDay];
    const cursor = new Date(Number(start.slice(0, 4)), Number(start.slice(4, 6)) - 1, Number(start.slice(6, 8)));
    let guard = 400;
    while (guard > 0) {
      const day = dayKeyOf(cursor.getTime());
      if (day > end) break;
      out.push(day);
      guard -= 1;
      cursor.setDate(cursor.getDate() + 1);
    }
    return out;
  }

  /** 读一天的流水；文件不存在 / 半截行都跳过，不抛 */
  async function readDay(day) {
    const raw = await readFile(fileOf(day), 'utf8').catch(() => '');
    if (!raw) return [];
    /** @type {any[]} */
    const out = [];
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed.game !== 'string' || typeof parsed.at !== 'number') continue;
        out.push({
          game: parsed.game,
          at: parsed.at,
          minutes: Number(parsed.minutes ?? 0),
          rounds: Number(parsed.rounds ?? 0),
          did: Array.isArray(parsed.did) ? parsed.did.filter((/** @type {any} */ item) => typeof item === 'string') : [],
          ...(typeof parsed.next === 'string' && parsed.next ? { next: parsed.next } : {}),
          ...(typeof parsed.intent === 'string' && parsed.intent ? { intent: parsed.intent } : {}),
        });
      } catch {
        // 半截行（写到一半掉电）跳过，不影响其它行
      }
    }
    return out;
  }

  async function readIndex() {
    try {
      const parsed = JSON.parse(await readFile(indexPath(), 'utf8'));
      if (!parsed || typeof parsed !== 'object') return {};
      /** @type {Record<string,{firstAt:number,lastAt:number,count:number}>} */
      const out = {};
      for (const [game, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry !== 'object') continue;
        const firstAt = Number(/** @type {any} */ (entry).firstAt ?? 0);
        if (!Number.isFinite(firstAt) || firstAt <= 0) continue;
        const lastAt = Number(/** @type {any} */ (entry).lastAt ?? 0);
        const count = Number(/** @type {any} */ (entry).count ?? 0);
        out[game] = {
          firstAt,
          lastAt: Number.isFinite(lastAt) && lastAt > 0 ? lastAt : firstAt,
          count: Number.isFinite(count) && count > 0 ? count : 1,
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  /** 写成功后更新索引（读-改-写） */
  async function bumpIndex(game, at) {
    const index = await readIndex();
    const prev = index[game];
    index[game] = {
      firstAt: prev ? Math.min(prev.firstAt, at) : at,
      lastAt: prev ? Math.max(prev.lastAt, at) : at,
      count: (prev?.count ?? 0) + 1,
    };
    await mkdir(absoluteDir(), { recursive: true });
    const tmp = `${indexPath()}.tmp`;
    await writeFile(tmp, JSON.stringify(index, null, 2), 'utf8');
    await rename(tmp, indexPath());
  }

  /** 超期日文件删掉；keepDays <= 0 时什么都不做（永久保留） */
  async function pruneOldFiles(today) {
    if (keepDays <= 0) return;
    const threshold = dayKeyOf(now() - keepDays * 24 * 60 * 60 * 1000);
    try {
      const files = await readdir(absoluteDir());
      await Promise.all(
        files
          .filter((name) => /^game-\d{8}\.jsonl$/.test(name))
          .map((name) => name.slice(5, 13))
          .filter((day) => day < threshold && day !== today)
          .map((day) => unlink(fileOf(day)).catch(() => undefined)),
      );
    } catch {
      // 清理失败不影响写入（下次还会再试）
    }
  }

  return {
    /** 改目录 / 保留期（重复 configure 会重置；旧栈同款） */
    configure(nextDir, keep) {
      const text = String(nextDir ?? '').trim();
      if (text) dir = text;
      if (typeof keep === 'number' && Number.isFinite(keep) && keep >= 0) keepDays = Math.floor(keep);
    },

    /**
     * 追加一条（收工时调）。
     *
     * `did` 为空也照写——「那天玩了两轮、各 20 分钟」本身就是事实。
     * 写失败返回 `false` 并留 warn：**不许悄悄丢**（20261103 改）。
     *
     * @param {{game:string, at:number, minutes:number, rounds:number, did:string[], next?:string, intent?:string}} record
     * @returns {Promise<boolean>}
     */
    async append(record) {
      const did = buildDid(record.did);
      const line = JSON.stringify({
        game: String(record.game).slice(0, 40),
        at: record.at,
        minutes: Math.max(0, Math.round(record.minutes)),
        rounds: Math.max(0, Math.round(record.rounds)),
        ...(did.length > 0 ? { did } : {}),
        ...(record.next ? { next: String(record.next).replace(/\s+/g, ' ').trim().slice(0, 200) } : {}),
        ...(record.intent ? { intent: String(record.intent).trim().slice(0, 120) } : {}),
      });

      const day = dayKeyOf(record.at);
      try {
        await mkdir(absoluteDir(), { recursive: true });
        await appendFile(fileOf(day), `${line}\n`, 'utf8');
        // 首玩索引：只在写成功后更新（失败了下次还能补上，不会记成「没玩过」）
        await bumpIndex(String(record.game), record.at);
        await pruneOldFiles(day);
        return true;
      } catch (error) {
        log.warn?.(`游戏流水没记下来（${day}）：${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },

    /** 读首玩索引（答「第一次玩是什么时候」用，不扫目录） */
    readIndex,

    /**
     * 按时间翻流水：`days` / `from`+`to` / `first` 三种问法。
     * 返回按 `at` 倒序（最近的在前）；`first` 时只有一条。
     *
     * @param {{ game?:string, days?:number, from?:string, to?:string, first?:boolean, limit?:number }} [opts]
     */
    async read(opts = {}) {
      const game = opts.game && opts.game.trim() ? opts.game.trim() : undefined;
      const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);

      if (opts.first) {
        if (!game) return [];
        const index = await readIndex();
        const entry = index[game];
        if (!entry) return [];
        const rows = (await readDay(dayKeyOf(entry.firstAt))).filter((row) => row.game === game);
        rows.sort((a, b) => a.at - b.at);
        return rows.slice(0, 1);
      }

      const from = opts.from ? parseDay(opts.from) : null;
      const to = opts.to ? parseDay(opts.to) : null;
      const days =
        from || to
          ? dayRange(from ?? to ?? '', to ?? from ?? '')
          : recentDays(Math.min(Math.max(Math.round(opts.days ?? 10), 1), 400));

      /** @type {any[]} */
      const all = [];
      for (const day of days) {
        for (const row of await readDay(day)) {
          if (!game || row.game === game) all.push(row);
        }
      }
      all.sort((a, b) => b.at - a.at);
      return all.slice(0, limit);
    },
  };
}

/** 形如 `20261001` / `2026-10-01` → 日键 */
function parseDay(input) {
  const match = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(String(input ?? '').trim());
  if (!match) return null;
  return `${match[1]}${match[2]}${match[3]}`;
}

/** 一行一条的渲染（`play_history` 用） */
export function renderGameHistory(list, nowMs = Date.now()) {
  if (!list || list.length === 0) return '这段时间没有游戏流水的记录。';
  return list
    .map((record) => {
      const parts = [renderWhen(record.at, nowMs), gameLabel(record.game)];
      const minutes = Math.max(0, Math.round(record.minutes));
      if (minutes > 0) parts.push(`${minutes} 分钟`);
      if (record.did?.length > 0) parts.push(record.did.join('；'));
      if (record.next) parts.push(`下次想${record.next}`);
      return parts.join(' · ');
    })
    .join('\n');
}

export { MAX_DID, MAX_DID_CHARS };