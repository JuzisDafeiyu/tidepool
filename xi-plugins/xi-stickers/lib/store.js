// @ts-check
/**
 * 表情包仓库（等价搬自旧栈 `src/stickers/store.ts`，680 行 → 这里逐方法对齐）
 *
 * 图片文件落本地目录，元数据（标签、风格、偏好分、使用记录）写在 `index.json`；
 * 30 天轻回归的时间戳单独写 `prefs.json`。重启后偏好还在，不依赖 MongoDB。
 *
 * **写失败会不会吞**（第零章 0.4 要判断的那条）：旧代码写索引失败是
 * `logger.warn` + 队列继续（`persist()` 里 `catch`）。这里**照搬**——写失败有 warn，
 * 不是静默；静默的只有两种：索引文件不存在（ENOENT，正常）和淘汰时删图 `unlink`
 * （图本来就要没了）。**eval 里那句话（「旧 store.append 写失败 catch {}」）说错了，
 * 以代码为准改了。**
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DRIFT_FACTOR,
  DRIFT_INTERVAL_MS,
  jitterOf,
  resolveVibeWeights,
  sampleIndex,
  scoreSticker,
} from './picker.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_CUTE = 50;
const MAX_VIBES = 4;
/** 翻库默认给几张、最多给几张（再多就只是烧 token） */
export const DEFAULT_BROWSE_LIMIT = 5;
export const MAX_BROWSE_LIMIT = 8;

/** 偏好选择的参数（对应 STICKER_PREF_ENABLED / STICKER_PICK_* / STICKER_AFFINITY_* …） */
export const DEFAULT_STICKER_PREF = {
  enabled: true,
  explore: 0.05,
  repeatHours: 24,
  affinityStep: 1,
  affinityPickStep: 3,
  affinityOwnerBonus: 15,
  affinityMax: 100,
  feedbackLike: 3,
  feedbackDislike: -8,
  dislikeBanDays: 7,
  evictMinIdleDays: 60,
};

/**
 * @typedef {{tags?:string[], usage?:string, desc?:string, vibe?:string[], cute?:number, fromOwner?:boolean}} StickerMeta
 * @typedef {{dir:string, max:number, logger?:any, pref?:Partial<typeof DEFAULT_STICKER_PREF>, random?:()=>number, now?:()=>number}} StoreOptions
 */

/**
 * @param {StoreOptions} options
 */
export function createStickerStore(options) {
  const dir = path.resolve(String(options.dir));
  const indexPath = path.join(dir, 'index.json');
  const prefsPath = path.join(dir, 'prefs.json');
  const max = Math.max(1, Number(options.max) || 1);
  const logger = options.logger ?? { info: () => {}, warn: () => {}, debug: () => {} };
  const pref = { ...DEFAULT_STICKER_PREF, ...(options.pref ?? {}) };
  const random = options.random ?? Math.random;
  const clock = options.now ?? Date.now;

  /** @type {any[]} */
  let index = [];
  /** @type {{lastDriftAt: string|null}} */
  let prefs = { lastDriftAt: null };
  /** @type {Promise<void>|null} */
  let ready = null;
  /** @type {Promise<void>} */
  let writeQueue = Promise.resolve();

  /** 初始化目录与索引，可以重复调用 */
  function init() {
    if (!ready) ready = load();
    return ready;
  }

  function idOf(buffer) {
    return createHash('sha1').update(buffer).digest('hex').slice(0, 16);
  }

  async function load() {
    try {
      await fs.mkdir(dir, { recursive: true });
      const raw = await fs.readFile(indexPath, 'utf8');
      const parsed = JSON.parse(raw);
      index = Array.isArray(parsed) ? parsed.filter(isSticker).map(normalizeSticker) : [];
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn(`表情包索引读取失败，将从空索引开始：${error instanceof Error ? error.message : String(error)}`);
      }
      index = [];
    }

    try {
      const raw = await fs.readFile(prefsPath, 'utf8');
      const parsed = JSON.parse(raw);
      prefs.lastDriftAt = typeof parsed?.lastDriftAt === 'string' ? parsed.lastDriftAt : null;
    } catch {
      prefs = { lastDriftAt: null };
    }

    if (driftIfDue()) {
      await persistPrefs();
      if (index.length > 0) await persist();
    }
  }

  /** 30 天轻回归：只对「橘子从没回应过」的图做 affinity × 0.95 */
  function driftIfDue() {
    const now = clock();
    const last = prefs.lastDriftAt ? Date.parse(prefs.lastDriftAt) : Number.NaN;

    // 第一次跑（或状态丢了）：从今天开始记，不凭空给全库打折
    if (!Number.isFinite(last)) {
      prefs.lastDriftAt = new Date(now).toISOString();
      return true;
    }
    if (now - last < DRIFT_INTERVAL_MS) return false;

    for (const sticker of index) {
      if (sticker.feedbackCount > 0) continue;
      sticker.affinity = Math.round(sticker.affinity * DRIFT_FACTOR * 100) / 100;
    }
    prefs.lastDriftAt = new Date(now).toISOString();
    return true;
  }

  /** 串行写索引，避免并发覆盖 */
  function persist() {
    const snapshot = JSON.stringify(index, null, 2);
    writeQueue = writeQueue
      .then(() => fs.writeFile(indexPath, snapshot, 'utf8'))
      .catch((error) => {
        logger.warn(`表情包索引写入失败：${error instanceof Error ? error.message : String(error)}`);
      });
    return writeQueue;
  }

  /** 偏好状态单独存一个小文件，不动 index.json 的结构 */
  async function persistPrefs() {
    try {
      await fs.writeFile(prefsPath, JSON.stringify(prefs, null, 2), 'utf8');
    } catch (error) {
      logger.warn(`表情包偏好状态写入失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 标签 / 使用场景是否对得上这个情绪词 */
  function matches(sticker, word) {
    return (
      (sticker.tags ?? []).some((tag) => {
        const value = tag.toLowerCase();
        return value.includes(word) || word.includes(value);
      }) || String(sticker.usage ?? '').toLowerCase().includes(word)
    );
  }

  /** 候选池：先按标签，再按情绪对应的 vibe 反查 */
  function candidates(word, weights) {
    const byTag = index.filter((item) => matches(item, word));
    if (byTag.length > 0) return byTag;
    if (!weights) return [];
    const vibes = Object.keys(weights);
    return index.filter((item) => (item.vibe ?? []).some((vibe) => vibes.includes(vibe)));
  }

  /** 被橘子嫌弃，还在冷落期 */
  function isBanned(sticker, now) {
    if (!sticker.bannedUntil) return false;
    const at = Date.parse(sticker.bannedUntil);
    return Number.isFinite(at) && at > now;
  }

  /** 同一张图的硬冷却：24 小时内直接排除，不只是降权 */
  function isCooling(sticker, now) {
    if (!sticker.lastUsedAt || pref.repeatHours <= 0) return false;
    const at = Date.parse(sticker.lastUsedAt);
    return Number.isFinite(at) && now - at < pref.repeatHours * HOUR_MS;
  }

  /** 闲置多久：发过的看上次发送，没发过的看收藏时间 */
  function idleMs(sticker, now) {
    const at = Date.parse(sticker.lastUsedAt ?? sticker.createdAt);
    return Number.isFinite(at) ? Math.max(0, now - at) : Number.POSITIVE_INFINITY;
  }

  /** 读取文件（不在读取时累加次数：发出去才算，见 markUsed） */
  async function readSticker(sticker) {
    try {
      return { sticker, buffer: await fs.readFile(path.join(dir, sticker.file)) };
    } catch (error) {
      logger.warn(`读取表情包失败（${sticker.file}）：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** 旧选图：发得最少 + 收藏最早，供 pref.enabled=false 回退 */
  async function pickLeastUsed(word) {
    const matchesList = index.filter((item) => matches(item, word));
    if (matchesList.length === 0) return null;
    matchesList.sort((a, b) => a.usedCount - b.usedCount || a.createdAt.localeCompare(b.createdAt));
    return readSticker(matchesList[0]);
  }

  return {
    init,
    /** 等索引写盘完成（优雅关闭用） */
    flush() {
      return writeQueue;
    },

    /** 这张图是不是已经在库里（打标前先问一句，免白花视觉调用） */
    async has(buffer) {
      await init();
      const id = idOf(buffer);
      return index.some((item) => item.id === id);
    },

    /** 收藏一张表情包，重复或已满（且没有可淘汰的）时返回 null */
    async add(buffer, ext, meta = {}) {
      await init();

      const id = idOf(buffer);
      if (index.some((item) => item.id === id)) return null;

      if (index.length >= max) {
        const evicted = await this.evict(meta.cute);
        if (!evicted) {
          logger.debug(`表情包仓库已满（${max}），跳过收藏`);
          return null;
        }
        logger.info(`表情包库满了，淘汰 ${evicted.id}（偏好 ${evicted.affinity.toFixed(0)}），收下新图`);
      }

      const file = `${id}.${ext}`;
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, file), buffer);

      const cute = clampNumber(meta.cute, DEFAULT_CUTE, 0, 100);
      const fromOwner = meta.fromOwner === true;
      /** @type {any} */
      const sticker = {
        id,
        file,
        tags: normalizeTags(meta.tags ?? []),
        usage: normalizeUsage(meta.usage),
        desc: normalizeDesc(meta.desc),
        createdAt: new Date(clock()).toISOString(),
        usedCount: 0,
        vibe: normalizeVibes(meta.vibe ?? []),
        cute,
        affinity: clampNumber(cute + (fromOwner ? pref.affinityOwnerBonus : 0), cute, 0, pref.affinityMax),
        lastUsedAt: null,
        fromOwner,
        bannedUntil: null,
        feedbackCount: 0,
      };

      index.push(sticker);
      await persist();
      return sticker;
    },

    /** 补充自动生成的标签 / 风格 / 初印象分（打标是异步的，存完再回填） */
    async setMeta(id, meta = {}) {
      await init();
      const sticker = index.find((item) => item.id === id);
      if (!sticker) return;

      if (meta.tags?.length > 0) sticker.tags = normalizeTags([...sticker.tags, ...meta.tags]);
      const usage = normalizeUsage(meta.usage);
      if (usage) sticker.usage = usage;
      const desc = normalizeDesc(meta.desc);
      if (desc) sticker.desc = desc;
      if (meta.vibe?.length > 0) sticker.vibe = normalizeVibes([...sticker.vibe, ...meta.vibe]);

      // 后补的 cute 只往上抬：已经用出感情的图不能被一次补标压回去
      if (meta.cute !== undefined) {
        const cute = clampNumber(meta.cute, sticker.cute, 0, 100);
        sticker.cute = cute;
        sticker.affinity = clampNumber(Math.max(sticker.affinity, cute), sticker.affinity, 0, pref.affinityMax);
      }

      await persist();
    },

    /** 按 id（或前几位）挑一张，找不到返回 null */
    async pickById(id) {
      await init();
      const value = String(id ?? '').trim().toLowerCase();
      if (!value) return null;
      const sticker = index.find((item) => item.id === value || item.id.startsWith(value));
      return sticker ? readSticker(sticker) : null;
    },

    /**
     * 按情绪挑一张
     * 1. 标签命中 → 候选池；2. 池空 → 按情绪对应风格反查；3. 仍空或全在冷却/冷落 → null（不发，不硬凑）
     */
    async pick(keyword) {
      await init();
      const word = String(keyword ?? '').trim().toLowerCase();
      if (!word) return null;
      if (!pref.enabled) return pickLeastUsed(word);

      const now = clock();
      const weights = resolveVibeWeights(word);
      const pool = candidates(word, weights).filter((item) => !isBanned(item, now) && !isCooling(item, now));
      if (pool.length === 0) {
        logger.debug(`表情包没有可用的：${keyword}`);
        return null;
      }

      const explore = clampNumber(pref.explore, 0, 0, 1);
      let chosen;
      if (random() < explore) {
        // 探索：从候选池里均匀取一张，压箱底的老图也有机会
        chosen = pool[Math.floor(clampNumber(random(), 0, 0, 0.999_999) * pool.length)];
      } else {
        const scores = pool.map((item) => {
          const score = scoreSticker(item, weights, now, jitterOf(random));
          return score * score;
        });
        chosen = pool[sampleIndex(scores, random)] ?? pool[0];
      }
      return readSticker(chosen);
    },

    /**
     * 翻库挑图：只读，不改任何分数
     * 跟 pick() 的区别是**不剔除冷落中与 24h 冷掉**的图——「看」不等于「发」。
     * 按同一套打分加权抽（抽中即移出），每次不重复。
     */
    async browse(keyword, limit) {
      await init();
      const maxCount = clampNumber(Math.floor(Number(limit) || DEFAULT_BROWSE_LIMIT), DEFAULT_BROWSE_LIMIT, 1, MAX_BROWSE_LIMIT);
      const word = String(keyword ?? '').trim().toLowerCase() ?? '';

      let pool = index;
      if (word) {
        const weights = resolveVibeWeights(word);
        const byTag = index.filter((item) => matches(item, word));
        pool =
          byTag.length > 0
            ? byTag
            : weights
              ? index.filter((item) => item.vibe.some((vibe) => Object.keys(weights).includes(vibe)))
              : [];
      }
      if (pool.length === 0) return [];

      const now = clock();
      const weights = word ? resolveVibeWeights(word) : null;
      const rest = [...pool];
      /** @type {any[]} */
      const picked = [];
      const count = Math.min(maxCount, rest.length);

      for (let i = 0; i < count; i += 1) {
        const scores = rest.map((item) => {
          const score = scoreSticker(item, weights, now, jitterOf(random));
          return score * score;
        });
        const chosen = rest.splice(sampleIndex(scores, random), 1)[0];
        if (chosen) picked.push(chosen);
      }
      return picked;
    },

    /**
     * 发出去之后记账：次数 +1、刷新时间、偏好加分（封顶）
     * `source='picked'`（她点名）比 `'random'`（系统抽的）加分更多。
     */
    async markUsed(id, source = 'random') {
      await init();
      const sticker = index.find((item) => item.id === id);
      if (!sticker) return;

      const step = source === 'picked' ? pref.affinityPickStep : pref.affinityStep;
      sticker.usedCount += 1;
      sticker.lastUsedAt = new Date(clock()).toISOString();
      sticker.affinity = clampNumber(sticker.affinity + step, sticker.affinity, 0, pref.affinityMax);
      await persist();
    },

    /** 橘子反馈：喜欢加一点；嫌弃扣分并冷落一段时间 */
    async applyFeedback(id, kind) {
      await init();
      const sticker = index.find((item) => item.id === id);
      if (!sticker) return;

      if (kind === 'like') {
        sticker.affinity = clampNumber(sticker.affinity + pref.feedbackLike, sticker.affinity, 0, pref.affinityMax);
      } else {
        sticker.affinity = clampNumber(sticker.affinity + pref.feedbackDislike, sticker.affinity, 0, pref.affinityMax);
        const days = Math.max(0, pref.dislikeBanDays);
        sticker.bannedUntil = new Date(clock() + days * DAY_MS).toISOString();
      }
      sticker.feedbackCount += 1;
      await persist();
    },

    /**
     * 库满时挑一张最不喜欢的淘汰
     * 只动「不是橘子发的、且闲置够久」的图；新图的 cute 不高于它就干脆不收。
     */
    async evict(newCute) {
      await init();
      // 没有初印象分就无从比较，宁可不收也不误删
      if (newCute === undefined) return null;

      const idleLimit = Math.max(0, pref.evictMinIdleDays) * DAY_MS;
      const now = clock();
      const pool = index.filter((item) => !item.fromOwner && idleMs(item, now) >= idleLimit);
      if (pool.length === 0) return null;

      pool.sort((a, b) => a.affinity - b.affinity || a.cute - b.cute || a.createdAt.localeCompare(b.createdAt));
      const victim = pool[0];
      if (newCute <= victim.affinity) return null;

      index = index.filter((item) => item.id !== victim.id);
      await fs.unlink(path.join(dir, victim.file)).catch(() => undefined);
      await persist();
      return victim;
    },

    /** 列出全部表情包 */
    async list() {
      await init();
      return [...index];
    },

    /** 当前收藏数量 */
    async count() {
      await init();
      return index.length;
    },

    /** 按 id 取文件（browse 之后要发时用） */
    async read(id) {
      await init();
      const sticker = index.find((item) => item.id === id);
      return sticker ? readSticker(sticker) : null;
    },

    /** 偏好的当前生效值（配置改了以后看这个，不要读 options） */
    prefs() {
      return { ...pref };
    },
  };
}

/* ── 清洗 ─────────────────────────────────────────────── */

/** 使用场景：压成一行，最多 30 字 */
function normalizeUsage(usage) {
  const value = String(usage ?? '').replace(/\s+/g, ' ').trim();
  if (!value) return undefined;
  return value.slice(0, 30);
}

/** 画面描述：压成一行，最多 120 字（翻库认图用，太长就是白烧 token） */
function normalizeDesc(desc) {
  const value = String(desc ?? '').replace(/\s+/g, ' ').trim();
  if (!value) return undefined;
  return value.slice(0, 120);
}

/** 标签：去空、去重、最多 6 个 */
function normalizeTags(tags) {
  const unique = new Set();
  for (const tag of tags ?? []) {
    const value = String(tag).trim().slice(0, 8);
    if (value) unique.add(value);
    if (unique.size >= 6) break;
  }
  return [...unique];
}

/** 风格：去空、去重、最多 4 个 */
function normalizeVibes(vibes) {
  const unique = new Set();
  for (const vibe of vibes ?? []) {
    const value = String(vibe).trim().slice(0, 8);
    if (value) unique.add(value);
    if (unique.size >= MAX_VIBES) break;
  }
  return [...unique];
}

function clampNumber(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 旧索引没有新字段：加载时补默认值，不报错、不迁移 */
function normalizeSticker(item) {
  const cute = clampNumber(item.cute, DEFAULT_CUTE, 0, 100);
  return {
    ...item,
    tags: normalizeTags(item.tags ?? []),
    usage: normalizeUsage(item.usage),
    desc: normalizeDesc(item.desc),
    usedCount: clampNumber(item.usedCount, 0, 0, Number.MAX_SAFE_INTEGER),
    vibe: normalizeVibes(item.vibe ?? []),
    cute,
    affinity: clampNumber(item.affinity, cute, 0, 100),
    lastUsedAt: typeof item.lastUsedAt === 'string' ? item.lastUsedAt : null,
    fromOwner: item.fromOwner === true,
    bannedUntil: typeof item.bannedUntil === 'string' ? item.bannedUntil : null,
    feedbackCount: clampNumber(item.feedbackCount, 0, 0, Number.MAX_SAFE_INTEGER),
  };
}

/** 判断索引里的对象是否像一条表情包记录（新字段缺失也认，后面统一补默认） */
function isSticker(value) {
  if (!value || typeof value !== 'object') return false;
  return (
    typeof value.id === 'string' &&
    typeof value.file === 'string' &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === 'string'
  );
}