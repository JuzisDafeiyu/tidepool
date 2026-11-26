// @ts-check
/**
 * xi-preferences —— 她自己的喜好档案。
 *
 * 照旧栈 src/preferences/store.ts：
 *   - 分数 -100~100，正 = 喜欢，负 = 不感冒；
 *   - **不做推荐任务、不做 KPI、没有配额**——只是她自己攒下来的印象；
 *   - 会成长（行为/她明说都加）、会漂移（超 30 天向 0 靠，防被第一印象锁死）。
 *
 * 工具只有两个：记一条（`pref_note`）、看一眼（`pref_list`）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { PreferenceStore, KIND_LABELS, PREFERENCE_KINDS } from './lib/store.js';

export const name = 'xi-preferences';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const inject = ['tools', 'xiCore'];

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('喜好档案总开关'),
  mentionWeight: z.number().default(5).description('她明说一次加多少分'),
  topN: z.number().default(5).description('注入时每类最多列几条'),
  driftDays: z.number().default(30).description('多少天没动就向 0 漂移一次'),
});

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-preferences] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-preferences] ${t}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const store = new PreferenceStore({
    file: path.join(dataRoot, 'preferences', 'preferences.json'),
    logger: log,
    cfg: {
      enabled: config?.enabled !== false,
      mentionWeight: Number(config?.mentionWeight ?? 5),
      topN: Number(config?.topN ?? 5),
      driftDays: Number(config?.driftDays ?? 30),
    },
  });

  void store.init().catch((error) => log.warn(`喜好档案初始化失败：${String(error)}`));

  const disposers = [];

  const register = (def) => {
    try {
      disposers.push(ctx.tools.register(def));
    } catch (error) {
      log.warn(`${def.name} 注册失败：${String(error)}`);
    }
  };

  // ── pref_note（她明说喜欢/不喜欢） ──
  register({
    name: 'pref_note',
    description:
      '记一条自己的喜好：你发现自己喜欢或不感冒某件事的时候，随手记一下。' +
      '这只是你自己的印象，不是任务、没有配额；以后挑东西时能想起来。',
    parameters: {
      type: 'object',
      properties: {
        /**
         * 喜欢/不喜欢什么（她自己怎么叫这事，比如「赛博朋克2077」）
         */
        key: { type: 'string', description: '喜欢/不喜欢什么（她自己怎么叫这事，比如「赛博朋克2077」）' },
        kind: {
          type: 'string',
          description: '类别：topic（内容）/ game（游戏）/ music（音乐）/ activity（做的事）/ food（吃的）/ other',
        },
        like: { type: 'boolean', description: 'true = 喜欢；false = 不感冒' },
        really: {
          type: 'boolean',
          description: '是不是「真的很喜欢、很久都不会变」。只有这种才标 true——标了就不会随时间漂移；只是最近觉得不错别标',
        },
      },
      required: ['key', 'like'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const key = String(args?.key ?? '').trim();
      if (!key) return '要记什么？说一句就行。';
      const kind = PREFERENCE_KINDS.includes(String(args?.kind)) ? String(args.kind) : 'other';
      const positive = args?.like !== false;
      const entry = store.noteMention(key, kind, positive);
      if (!entry) return '这条没记上。';
      // 「真的很喜欢」：打锚点，以后不随时间漂移（这是长情，不是锁死）
      const anchored = positive && args?.really === true;
      if (anchored) store.setAnchor(key, kind, true);
      const label = KIND_LABELS[kind] ?? '其他';
      return `记下了：${positive ? '喜欢' : '不感冒'}「${key}」（${label}）` +
        `${anchored ? '，这个我认准了' : ''}。` +
        `现在这件在你心里的分是 ${entry.score > 0 ? '+' : ''}${entry.score}。`;
    },
  });

  // ── pref_list（看自己的喜好） ──
  register({
    name: 'pref_list',
    description: '看一眼自己攒下来的喜好（喜欢什么、不感冒什么）。不用常看，想起来了看一眼。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: '只看某一类（可空）' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const hint = store.renderHint();
      if (!hint) return '还没攒下什么喜好。';
      const kind = String(args?.kind ?? '').trim();
      if (!kind || !PREFERENCE_KINDS.includes(kind)) return hint;
      const liked = store.topOf(kind).map((e) => e.key);
      const avoided = store.avoidOf(kind).map((e) => e.key);
      if (liked.length === 0 && avoided.length === 0) return `${KIND_LABELS[kind]}这一类还没攒下什么。`;
      const parts = [];
      if (liked.length) parts.push(`喜欢 ${liked.join('、')}`);
      if (avoided.length) parts.push(`不感冒 ${avoided.join('、')}`);
      return `${KIND_LABELS[kind]}：${parts.join('；')}`;
    },
  });

  // 暴露给 xi-context：每轮注入「你的喜好」（空档案返回空串，不占提示词）
  const service = {
    store,
    renderHint: () => store.renderHint(),
    topOf: (kind, n) => store.topOf(kind, n),
    avoidOf: (kind, n) => store.avoidOf(kind, n),
    /** 行为信号（一天最多一次）：做过 ≠ 喜欢，但做得多了自己会长出来 */
    noteBehavior: (key, kind, options) => store.noteBehavior(key, kind, options),
    /** 她自己认定「真的很喜欢」→ 不参与漂移 */
    setAnchor: (key, kind, anchor = true) => store.setAnchor(key, kind, anchor),
  };
  try {
    ctx.provide?.('xiPreferences', service);
  } catch (error) {
    log.warn(`xiPreferences 服务注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
    void store.close();
  });

  log.info(`喜好档案已就绪：pref_note / pref_list`);
}
