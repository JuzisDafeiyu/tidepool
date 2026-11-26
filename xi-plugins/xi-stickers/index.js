// @ts-check
/**
 * xi-stickers —— 她自己的表情包（等价搬自旧栈 `src/stickers/`）
 *
 * **这一批只搬了「怎么挑」**（`lib/picker.js`：加权随机 + 新鲜度 + 探索 + 30 天漂移 + 反馈正则）。
 * 仓库（`store.ts`，23 KB）、选图/打标/浏览/工具留到下一批——一次搬完就是扯到蛋。
 *
 * 为什么不先搬仓库：挑图算法是「她有偏爱但每次不一定是同一张」的那条命根子，
 * 也是唯一能在没有图片文件、没有 MongoDB 的机器上离线验的部分。
 *
 * **不注册工具**：这一批没有对外的口，只有给下一批用的纯函数。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import {
  classifyFeedback,
  DRIFT_FACTOR,
  freshnessOf,
  jitterOf,
  moodWeightFor,
  normAffinity,
  resolveVibeWeights,
  sampleIndex,
  scoreSticker,
} from './lib/picker.js';
import { renderBrowseList } from './lib/browse.js';
import { parseStickerMark, stripStickerMarkers } from './lib/mark.js';
import { createStickerStore } from './lib/store.js';

export const name = 'xi-stickers';

export const Config = z.object({
  enabled: z.boolean().default(true).description('表情包是否装配（旧键 STICKER_ENABLED）'),
  dir: z
    .string()
    .default(process.env.STICKER_DIR || 'data/stickers')
    .description('表情包目录（相对仓库根；图片 + index.json + prefs.json）'),
  max: z.number().default(Number(process.env.STICKER_MAX ?? 300)).description('最多收几张（旧键 STICKER_MAX）'),
  prefEnabled: z.boolean().default(process.env.STICKER_PREF_ENABLED !== 'false').description('加权随机选图；关掉回退「发得最少 + 最早收藏」'),
  explore: z.number().default(Number(process.env.STICKER_PICK_EXPLORE ?? 0.05)).description('探索概率：均匀随机取一张，老图不永远沉底'),
  repeatHours: z.number().default(Number(process.env.STICKER_PICK_REPEAT_HOURS ?? 24)).description('同一张图的硬冷却小时数'),
  affinityStep: z.number().default(Number(process.env.STICKER_AFFINITY_STEP ?? 1)).description('系统抽中的那张，偏好加多少'),
  affinityPickStep: z.number().default(Number(process.env.STICKER_AFFINITY_PICK_STEP ?? 3)).description('她点名发的那张，偏好加多少'),
  affinityOwnerBonus: z.number().default(Number(process.env.STICKER_AFFINITY_OWNER_BONUS ?? 15)).description('橘子发的图初始偏好加成'),
  affinityMax: z.number().default(Number(process.env.STICKER_AFFINITY_MAX ?? 100)).description('偏好上限'),
  feedbackLike: z.number().default(Number(process.env.STICKER_FEEDBACK_LIKE ?? 3)).description('橘子喜欢，加多少'),
  feedbackDislike: z.number().default(Number(process.env.STICKER_FEEDBACK_DISLIKE ?? -8)).description('橘子嫌弃，扣多少'),
  dislikeBanDays: z.number().default(Number(process.env.STICKER_DISLIKE_BAN_DAYS ?? 7)).description('被嫌弃后冷落几天'),
  evictMinIdleDays: z.number().default(Number(process.env.STICKER_EVICT_MIN_IDLE_DAYS ?? 60)).description('淘汰候选的最低闲置天数'),
  catalogLimit: z.number().default(Number(process.env.STICKER_CATALOG_LIMIT ?? 30)).description('每轮塞给她的清单最多几行（旧栈 STICKER_CATALOG_LIMIT）'),
});

export const inject = ['xiCore', 'tools'];

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-stickers] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-stickers] ${t}`),
    debug: (/** @type {string} */ t) => ctx.logger?.debug?.(`[xi-stickers] ${t}`),
  };

  const cfg = {
    enabled: true,
    dir: 'data/stickers',
    max: 300,
    prefEnabled: true,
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
    catalogLimit: 30,
    ...(config ?? {}),
  };
  if (cfg.enabled === false) {
    log.info('表情包没开——不提供 xiStickers');
    return;
  }

  const repoRoot = String(core?.paths?.repoRoot ?? process.cwd());
  const dir = path.isAbsolute(String(cfg.dir)) ? String(cfg.dir) : path.join(repoRoot, String(cfg.dir));

  const store = createStickerStore({
    dir,
    max: Number(cfg.max),
    logger: log,
    pref: {
      enabled: cfg.prefEnabled !== false,
      explore: Number(cfg.explore),
      repeatHours: Number(cfg.repeatHours),
      affinityStep: Number(cfg.affinityStep),
      affinityPickStep: Number(cfg.affinityPickStep),
      affinityOwnerBonus: Number(cfg.affinityOwnerBonus),
      affinityMax: Number(cfg.affinityMax),
      feedbackLike: Number(cfg.feedbackLike),
      feedbackDislike: Number(cfg.feedbackDislike),
      dislikeBanDays: Number(cfg.dislikeBanDays),
      evictMinIdleDays: Number(cfg.evictMinIdleDays),
    },
  });

  void store.init();

  /* ── 工具：翻库（只给文字清单；看图挑等图片域搬完再补） ───────────── */
  /** @type {Array<() => void>} */
  const disposers = [];
  try {
    disposers.push(
      ctx.tools.register({
        name: 'sticker_browse',
        description:
          '翻自己的表情包库，看几张具体长什么样，再决定发哪一张。' +
          '只有「想发某张具体的但记不清长什么样」或「想先看看有哪些」时才用；平时直接写 [表情:情绪词] 让系统抽就行。' +
          '返回候选编号；这批还看不见图，只能按标签和编号挑。',
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', maxLength: 24, description: '情绪 / 场景词，比如「摸鱼」「委屈」；不给就随机翻几张' },
            limit: { type: 'integer', minimum: 1, maximum: 8, description: '这次看几张，1~8；不填按配置' },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'string' },
          render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
        },
        timeoutMs: 20_000,
        async execute(/** @type {any} */ args) {
          const keyword = String(args?.keyword ?? '').trim();
          const limit = Number(args?.limit ?? 5);
          try {
            const candidates = await store.browse(keyword || undefined, limit);
            if (candidates.length === 0) {
              return keyword
                ? `库里没有「${keyword}」这一类的表情。别拿近义词硬凑——想发就换个词再看看，或者这次就不发。`
                : '表情包库现在是空的，没有表情可翻。';
            }
            return `${renderBrowseList(candidates, keyword || undefined)}\n（这批还没接图片，只能按文字挑。）`;
          } catch (error) {
            log.warn(`翻表情包库失败：${String(error)}`);
            return '翻库的时候出错了，可能是文件读不了。过会儿再试。';
          }
        },
      }),
    );
  } catch (error) {
    log.warn(`sticker_browse 注册失败：${String(error)}`);
  }

  /*
   * sticker_save：把刚画好的那张收进库。
   *
   * 旧栈先过一遍打标器（自动补 tags/vibe/cute）——新栈的 tagger 还没搬，
   * 所以**只用她自己给的 tags/usage**；没给就退回「这张画的是什么」当场景，
   * 不编标签、不装打过标。
   */
  try {
    disposers.push(
      ctx.tools.register({
        name: 'sticker_save',
        description:
          '把刚画好的那张图存进自己的表情包库。他说「存下来」「收好」「以后当表情用」时调用；只有它返回「已存进表情包库」之后，才能在回复里说已经存好。',
        parameters: {
          type: 'object',
          properties: {
            tags: {
              type: 'array',
              items: { type: 'string', maxLength: 8 },
              maxItems: 6,
              description: '情绪 / 场景标签，尽量给两到四个，例如 ["可爱","得意"]',
            },
            usage: { type: 'string', maxLength: 30, description: '什么时候适合发这张，一句话，例如「他求表扬的时候」' },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'string' },
          render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
        },
        timeoutMs: 30_000,
        async execute(/** @type {any} */ input) {
          const turn = (() => {
            try {
              return ctx.get?.('xiTurn', false)?.get?.() ?? (globalThis)[Symbol.for('xi.turn')]?.get?.() ?? null; // 已经是懒取，无需改
            } catch {
              return null;
            }
          })();
          if (!turn) return '现在没法存表情包。';

          const owner = Number(core?.ownerQq ?? 0) || 0;
          const qq = Number(turn.speakerQq ?? 0) || 0;
          if (!owner || qq !== owner) return '表情包只收他让存的那张。';

          const image = (() => {
            try {
              return ctx.get?.('xiImage', false) ?? null;
            } catch {
              return null;
            }
          })();
          if (!image?.runner) return '画图那边没开，这张存不进表情包库；就直说没存上。';

          const job = await image.runner.lastDoneJob(String(qq));
          if (!job?.file) return '没找到刚画好的图：要么还没出图，要么那张已经超过一小时了。等图画出来再存。';

          try {
            const buffer = await readFile(job.file);
            const ext = path.extname(job.file).replace('.', '') || 'png';
            const tags = [...new Set((input?.tags ?? []).map((t) => String(t).trim()).filter(Boolean))].slice(0, 6);
            const usage =
              String(input?.usage ?? '').trim() ||
              String(job.scene ?? '').replace(/\s+/g, ' ').trim().slice(0, 30) ||
              undefined;

            const saved = await store.add(buffer, ext, { tags, usage });
            if (!saved) return '这张已经在库里了（内容重复），或者表情包库满了（没有更差的旧图可淘汰），这次没新增。';

            const count = await store.count();
            rebuildCatalog();
            log.info(
              `已收藏表情包 ${saved.id}（库里 ${count} 张）${usage ? `｜适用场景：${usage}` : ''}${tags.length ? `｜标签：${tags.join('、')}` : ''}`,
            );
            return (
              `已存进表情包库：编号 ${saved.id}` +
              (usage ? `，适用场景「${usage}」` : '') +
              (tags.length > 0 ? `，标签 ${tags.join('、')}` : '') +
              `，现在库里有 ${count} 张。`
            );
          } catch (error) {
            log.warn(`存表情包失败：${String(error)}`);
            return `存表情包失败：${error instanceof Error ? error.message : String(error)}。跟他说没存上，别装作存好了。`;
          }
        },
      }),
    );
  } catch (error) {
    log.warn(`sticker_save 注册失败：${String(error)}`);
  }

  /**
   * 把库渲染成「情绪词｜几张」的清单，每轮塞给她看（等价旧栈 `chat.ts` 的 formatStickerCatalog）
   *
   * 为什么不列编号：列了编号她会一直抄同一张，就变回固定台词了。
   * 清单太长会撑提示词，条数由 `catalogLimit` 控（旧栈 STICKER_CATALOG_LIMIT 默认 30）。
   *
   * @param {number} [limit]
   * @returns {Promise<string>} 空库返回 ''（没得挑就别教她写标记）
   */
  async function catalog(limit) {
    const maxItems = Math.max(1, Math.floor(Number(limit ?? cfg.catalogLimit ?? 30) || 30));
    const all = await store.list();
    if (all.length === 0) return '';

    /** @type {Map<string, { count: number, scene: string }>} */
    const groups = new Map();
    for (const item of all) {
      const word = String(item.tags?.[0] ?? item.vibe?.[0] ?? '').trim();
      if (!word) continue;
      const scene = String(item.usage ?? '').trim();
      const group = groups.get(word);
      if (group) {
        group.count += 1;
        if (!group.scene && scene) group.scene = scene;
      } else {
        groups.set(word, { count: 1, scene });
      }
    }

    const lines = [...groups.entries()]
      .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .slice(0, maxItems)
      .map(([word, group]) => `- ${word}（${group.count} 张）${group.scene ? `｜比如「${group.scene}」` : ''}`);

    if (lines.length === 0) return '';

    return [
      '【表情包库】（这份清单只给你自己看，别回给他，也别念出来）',
      `一共 ${all.length} 张，按情绪点单，系统会替你挑一张；想指定具体哪张就先用 sticker_browse 翻出来看。`,
      ...lines,
      '想发的时候在回复最后单独写 [表情:情绪词]；没有对得上的就别发，一条最多一张。',
    ].join('\n');
  }

  /*
   * 清单要给 xi-context 每轮同步取（组装提示词的路径不能等异步），
   * 所以算一遍存着，库变了（收新图 / 淘汰）再重算。空库时是 ''，那一段就不出现。
   */
  let catalogText = '';
  const rebuildCatalog = () => {
    catalog()
      .then((text) => {
        catalogText = text;
      })
      .catch((error) => log.warn(`表情包清单算不出来：${String(error)}`));
  };

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  try {
    ctx.provide?.('xiStickers', {
      store,
      stripMarkers: stripStickerMarkers,
      parseMark: parseStickerMark,
      /** 每轮塞给她的「情绪词｜几张」清单（异步版，空库返回 ''） */
      catalog,
      /** 同步版：给 xi-context 组装提示词用（读缓存，库变了会重算） */
      renderHint: () => catalogText,
      /** 挑图用的纯函数（工具与打标直接用） */
      resolveVibeWeights,
      moodWeightFor,
      freshnessOf,
      normAffinity,
      scoreSticker,
      jitterOf,
      sampleIndex,
      classifyFeedback,
      drift: { intervalMs: 30 * 24 * 3_600_000, factor: DRIFT_FACTOR },
      settings: store.prefs(),
    });
  } catch (error) {
    log.warn(`provide('xiStickers') 失败：${String(error)}`);
  }

  void store.count().then(
    (count) => {
      log.info(`表情包已就绪：${count} 张（${dir}）；挑图 + 清单 + 发图已接`);
      rebuildCatalog();
    },
    () => log.info(`表情包目录已就绪（${dir}）；挑图 + 清单 + 发图已接`),
  );

  ctx.on?.('dispose', () => {
    void store.flush();
  });
}