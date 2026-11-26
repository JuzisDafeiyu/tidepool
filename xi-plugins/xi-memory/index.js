// @ts-check
/**
 * xi-memory —— 汐的记忆（批次 3 第一步：只读接上旧栈数据）。
 *
 * 设计口径（设计文档 5.5 / 5.5.1 / 5.5.2）：
 *   - **存储不动**：还是旧栈那个 Mongo（`messages` / `memories`），集合与字段一律不改；
 *   - **入口统一**：对外只暴露一个 `ctx.xiMemory`，上层不再分辨「原话 / 记忆 / 经历」；
 *   - **语义不混**：原话与记忆条目仍分开存（经历层后续接进同一个入口）。
 *
 * 这一步只做读：
 *   stats()            规模概览（自检用）
 *   recentMessages()   最近原话（跨会话原话窗口要用）
 *   searchMemories()   按关键词 / 重要性取记忆
 *   profileMemories()  画像类记忆（type=profile / importance 高的）
 *   buildMemoryBlock() 拼成人话的一段，供注入
 */
import fs from 'node:fs';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { embedTexts, cosine } from '../xi-core/lib/embed.js';
import { insertExperience, ensureExperienceIndexes, queryExperience } from './lib/records.js';
import { parseMemoriesFromText } from './lib/extract.js';
import { buildDueBlock } from './lib/due.js';
import { ensureIndexes } from './lib/indexes.js';
import { DEFAULT_PROMOTION, filterExistingKeys, writeMemory } from './lib/upsert.js';
import { isGroupScope, memoryFilterFor, messageFilterFor, scopeOfSession } from './lib/scope.js';
import { createExperienceStore, formatExperienceLines, formatRecentDays, formatWeeklyNudge, preferenceSignalOf } from './lib/experience.js';
import {
  segmentStartsAt,
  addGap,
  subtractGap,
  pickQuotes,
  renderMessages,
  summarizeText,
  formatDigest,
  DigestStore,
  SEGMENT_KEEP_DAYS,
  MONTH_KEEP,
  ROLLUP_KEEP,
  dayKey,
  monthKey,
} from './lib/digest.js';
import { createReflection, isReflectionKey } from './lib/reflection.js';
import { ensureEmbedService } from './lib/embed-service.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXTRACT_PROMPT_FILE = path.join(HERE, 'prompts', 'memory-extract.md');
const DIGEST_PROMPT_FILE = path.join(HERE, 'prompts', 'digest.prompt.md');
const REFLECTION_PROMPT_FILE = path.join(HERE, 'prompts', 'reflection.prompt.md');

export const name = 'xi-memory';

/** 配置 schema：dsh UI 插件配置表单（连接参数也在这里改，不再依赖 .env） */
export const Config = z.object({
  mongoUri: z.string().default('mongodb://127.0.0.1:27017').description('MongoDB 连接串'),
  dbName: z.string().default('qq_bot').description('库名（旧栈同名库，结构与字段不改）'),
  ownerId: z.string().default('').description('记忆归属（旧栈 OWNER_QQ）：填橘子的 QQ；留空 = 不写记忆'),
  /*
   * 20261117：原来只有 `.default(false)`，`.env` 里写 `MEMORY_WRITE_ENABLED` 一点都不生效——
   * preset 由 `.env` 生成，生成器扫不到 env 键就永远出不来这一项，preflight 只能报「来自插件默认」。
   * 要开只能去手改 preset，而 preset 是生成物、下次 --write 就被抹掉。所以补上 env 读法（写法同 xi-doc 那批）。
   * 默认仍是关：行为不变，只是「要开的时候有路」。
   */
  writeEnabled: z
    .boolean()
    .default(process.env.MEMORY_WRITE_ENABLED === 'true')
    .description('把对话写回 Mongo（原话 + 自动提取记忆）；迁移期保持关'),
  experienceFromMongo: z
    .boolean()
    .default(false)
    .description('她翻「这几天做过什么」时读合并库（Mongo）而不是 data/experience；导入完、对数对上了再打开'),
  playPrefStep: z
    .number()
    .default(0.2)
    .description('玩手机 / 玩游戏的喜好涨幅（做一次最多加这么多；0.2 = 连着玩五天才算「喜欢」，之前只算「有点意思」）'),
  extractEvery: z.number().default(6).description('每多少条用户消息自动提炼一次记忆（0 = 不自动）'),
  digestEnabled: z.boolean().default(false).description('对话摘要（L1 段 + 日/月/远期卷滚动）'),
  memoryTopK: z.number().default(10).description('每轮注入的记忆条数上限'),
  pinnedMax: z.number().default(50).description('关系档案（pinned）上限：超了只降级最老最低的一条，不删'),
  embedBaseUrl: z
    .string()
    .default('')
    .description('本地嵌入服务地址（旧栈 MEMORY_EMBED_BASE_URL，默认 http://127.0.0.1:11435；留空=默认）'),
  embedModel: z.string().default('').description('嵌入模型名（旧栈 MEMORY_EMBED_MODEL，默认 BAAI/bge-small-zh-v1.5）'),
  embedAutoStart: z
    .boolean()
    .default(true)
    .description('启动时自动拉起本地嵌入服务（旧栈 MEMORY_EMBED_AUTOSTART；起不来只 warn，检索退关键词）'),
  reflectionEnabled: z
    .boolean()
    .default(false)
    .description('记忆凝练（9.9，旧栈 MEMORY_REFLECTION_ENABLED）：每周把零碎记忆熬成一条「我想明白了什么」'),
  reflectionDays: z.number().default(7).description('凝练周期（天，旧栈 MEMORY_REFLECTION_DAYS）'),
  reflectionMaxItems: z.number().default(40).description('一次凝练最多拿几条原料（旧栈 MEMORY_REFLECTION_MAX_ITEMS）'),
  reflectionMaxChars: z.number().default(220).description('一条凝练的字数上限（旧栈 MEMORY_REFLECTION_MAX_CHARS）'),
});

export const inject = ['xiCore'];

/** 从消息 content（可能是字符串或 content blocks 数组）抽纯文本 */
function extractTextBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && block?.text)
    .map((block) => block.text)
    .join('');
}

/** 分词：英文/数字整词 + 中文单字与相邻双字（沾边的词越多越像那件事） */
function tokenize(text) {
  const tokens = new Set();
  for (const match of String(text).matchAll(/[a-zA-Z0-9]+/g)) tokens.add(match[0].toLowerCase());
  const cjk = String(text).replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i < cjk.length; i += 1) {
    tokens.add(cjk[i]);
    if (i + 1 < cjk.length) tokens.add(cjk.slice(i, i + 2));
  }
  return [...tokens].filter((t) => t.length > 0);
}

/** 旧 .env 里的布尔写法（true / 1 / yes / on） */
function envFlag(value) {
  const text = String(value ?? '')
    .trim()
    .toLowerCase();
  return text === 'true' || text === '1' || text === 'yes' || text === 'on';
}

/** 极简 .env 读取（宿主 cwd 不是仓库根，dotenv 不会自动加载旧栈的 .env） */
function readEnvFile(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      out[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  } catch {
    /* 没有 .env 就用默认值 */
  }
  return out;
}

const DEFAULTS = {
  /** Mongo 连接串 */
  mongoUri: 'mongodb://127.0.0.1:27017',
  /** 旧栈默认库名 */
  dbName: 'qq_bot',
  /** 跨会话原话窗口 */
  recentTurns: 30,
  recentChars: 2000,
  recentWindowH: 72,
  /** 注入的记忆条数 */
  memoryTopK: 10,
  /** 是否把 xi 会话的对话写回 Mongo。默认 false：迁移期 dry-run 只读，别污染她的真实记忆 */
  writeEnabled: false,
  /** 提取用模型（读 agentDefaultModel 失败时回退到这两个） */
  provider: '',
  model: '',
  /** 记忆归属的 ownerId（旧栈 OWNER_QQ）；空则跳过写记忆 */
  ownerId: '',
  /** 每累计多少条用户消息自动提炼一次记忆（0 = 不自动，只手动） */
  extractEvery: 6,
  /** 摘要（digest）总开关：默认关（切主后再开） */
  digestEnabled: false,
  /** 摘要 JSON 落盘目录 */
  digestDir: '',
  /** 摘要 tick 间隔（毫秒） */
  digestIntervalMs: 600_000,
  /** 段内消息数低于此值就并入下一段 */
  digestMinMessages: 4,
  /** 单次生成输入字数上限 */
  digestInputMaxChars: 4000,
  /** 段摘要字数上限 */
  digestSegmentChars: 250,
  /** 注入总预算（字） */
  digestMaxChars: 2500,
  /** 一次从库里捞多少条候选 */
  digestFetchWindow: 2000,
  /** 日卷 / 月卷 / 远期卷字数上限 */
  digestDayChars: 500,
  digestMonthChars: 1000,
  digestRollupChars: 1500,
  /** 日卷保留天数 */
  digestKeepDays: 90,
  /** followup 巩固：是否把到点的 followup 注入上下文（旧栈 MEMORY_FOLLOWUP_INJECT 默认 true） */
  followupInject: true,
  /** 到点的事：最多注入几条 / 多少字 / 只看多久内到期的 */
  dueMaxItems: 3,
  dueMaxChars: 300,
  dueWindowDays: 14,
  /** 本地嵌入服务（旧栈 MEMORY_EMBED_*）：默认 11435 + bge-small-zh-v1.5 */
  embedBaseUrl: 'http://127.0.0.1:11435',
  embedModel: 'BAAI/bge-small-zh-v1.5',
  embedAutoStart: true,
  /** 记忆凝练（9.9）：默认关，与旧栈 MEMORY_REFLECTION_ENABLED=false 一致 */
  reflectionEnabled: false,
  reflectionDays: 7,
  reflectionMaxItems: 40,
  reflectionMaxChars: 220,
};

export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-memory] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-memory] ${t}`),
  };

  const repoRoot = core?.paths?.repoRoot ?? path.resolve(HERE, '../..');
  const env = readEnvFile(path.join(repoRoot, '.env'));
  const cfg = {
    ...DEFAULTS,
    ...(config ?? {}),
    // 连接参数优先级：插件 Config（UI 可改）> .env（兼容旧机）> 默认值。
    // 注意：schema 带默认值，所以 UI 没改时这里拿到的就是默认值（= 插件说了算）。
    mongoUri:
      String(config?.mongoUri ?? '').trim() || env.MONGODB_URI || process.env.MONGODB_URI || DEFAULTS.mongoUri,
    dbName: String(config?.dbName ?? '').trim() || env.MONGODB_DB || process.env.MONGODB_DB || DEFAULTS.dbName,
    ownerId:
      String(config?.ownerId ?? '').trim() ||
      String(core?.ownerQq ?? '') ||
      env.OWNER_QQ ||
      process.env.OWNER_QQ ||
      DEFAULTS.ownerId,
    provider: env.DSH_PROVIDER || process.env.DSH_PROVIDER || DEFAULTS.provider,
    model: env.DSH_MODEL || process.env.DSH_MODEL || DEFAULTS.model,
    // 本地嵌入服务：UI 留空就回退旧 .env（MEMORY_EMBED_*），再回退默认
    embedBaseUrl:
      String(config?.embedBaseUrl ?? '').trim() ||
      String(env.MEMORY_EMBED_BASE_URL ?? process.env.MEMORY_EMBED_BASE_URL ?? '').trim() ||
      DEFAULTS.embedBaseUrl,
    embedModel:
      String(config?.embedModel ?? '').trim() ||
      String(env.MEMORY_EMBED_MODEL ?? process.env.MEMORY_EMBED_MODEL ?? '').trim() ||
      DEFAULTS.embedModel,
    // 默认开；UI 或旧 .env 显式写 false 才关（起不来也只 warn，不挡对话）
    embedAutoStart:
      !(config?.embedAutoStart === false) &&
      String(env.MEMORY_EMBED_AUTOSTART ?? process.env.MEMORY_EMBED_AUTOSTART ?? '')
        .trim()
        .toLowerCase() !== 'false',
    // 凝练：UI 开关或旧 .env 任一打开即开（旧键名 MEMORY_REFLECTION_*）
    reflectionEnabled:
      config?.reflectionEnabled === true || envFlag(env.MEMORY_REFLECTION_ENABLED ?? process.env.MEMORY_REFLECTION_ENABLED),
    reflectionDays:
      Number(config?.reflectionDays ?? 0) ||
      Number(env.MEMORY_REFLECTION_DAYS ?? process.env.MEMORY_REFLECTION_DAYS ?? 0) ||
      DEFAULTS.reflectionDays,
    reflectionMaxItems:
      Number(config?.reflectionMaxItems ?? 0) ||
      Number(env.MEMORY_REFLECTION_MAX_ITEMS ?? process.env.MEMORY_REFLECTION_MAX_ITEMS ?? 0) ||
      DEFAULTS.reflectionMaxItems,
    reflectionMaxChars:
      Number(config?.reflectionMaxChars ?? 0) ||
      Number(env.MEMORY_REFLECTION_MAX_CHARS ?? process.env.MEMORY_REFLECTION_MAX_CHARS ?? 0) ||
      DEFAULTS.reflectionMaxChars,
  };

  let client = null;
  let db = null;
  let messages = null;
  let memories = null;
  let ready = false;
  /** 每个场景一份缓存（private / group:<群号>）：context.text 每轮同步读 */
  const narrativeCache = new Map();
  /** 「带最近原话」那份缓存的 key 后缀（只给刚开的会话用一次） */
  const RECENT_KEY_SUFFIX = '|recent';
  /** 新会话时补多少句原话（跟旧实现一样 8 句） */
  const FRESH_SESSION_RECENT_TURNS = 8;
  let refreshing = false;
  /** 自动提取的触发计数与并发锁 */
  let userTurnsSinceExtract = 0;
  let extracting = false;
  /** 摘要：本地 JSON 落盘 + 并发锁 */
  const digestDir =
    cfg.digestDir || path.join(core?.paths?.dataRoot ?? path.resolve(path.resolve(HERE, '../..'), 'data'), 'memory', 'digests');
  const digestStore = new DigestStore(digestDir, { warn: (t) => log.warn(t) });
  let digestRunning = false;

  // 她的经历（她自己做过什么）：按月 jsonl，append-only
  const experienceDir = path.join(core?.paths?.dataRoot ?? path.resolve(path.resolve(HERE, '../..'), 'data'), 'experience');
  const experience = createExperienceStore(experienceDir, log);

  /**
   * 调模型取最终文本（只收 text-delta，避开推理模型的 reasoning-delta；带超时）。
   * 提取与摘要共用。失败抛错，由调用方降级。
   */
  const streamText = async (messages, options = {}) => {
    const llm = ctx.get?.('llm', false);
    if (!llm?.stream) throw new Error('没有 llm 服务');
    const selection = ctx.get?.('agentDefaultModel', false)?.currentSelection?.() ?? {};
    const provider = options.provider || cfg.provider || selection.provider || 'deepseek-account';
    const model = options.model || cfg.model || selection.model || 'deepseek-flash';
    const timeoutMs = options.timeoutMs ?? 30_000;

    const collect = async () => {
      let out = '';
      for await (const chunk of llm.stream({ provider, model, messages })) {
        if (chunk?.type === 'text-delta' && chunk?.text) out += chunk.text;
      }
      return out;
    };

    return await Promise.race([
      collect(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`模型流超时（${timeoutMs}ms）`)), timeoutMs).unref?.(),
      ),
    ]);
  };

  const connect = async () => {
    try {
      /*
       * 两个选项都是为了「别挡着 dsh 退出」：
       *   - maxIdleTimeMS：空闲连接 1 分钟就关掉。dsh 更新时如果没在查库，
       *     socket 已经是断的，就不会把进程钉住（报 graceful deadline exceeded）；
       *   - maxPoolSize：池子小一点，最多 2 条空闲连接，退出阻力更小。
       */
      client = new MongoClient(cfg.mongoUri, {
        serverSelectionTimeoutMS: 5000,
        maxIdleTimeMS: 60_000,
        maxPoolSize: 2,
      });
      await client.connect();
      db = client.db(cfg.dbName);
      await db.command({ ping: 1 });
      messages = db.collection('messages');
      memories = db.collection('memories');
      ready = true;
      // 索引：旧栈在 init() 里建 10 个；新栈一直没建，等于「靠数据少才没露馅」。
      // 失败只告警不挡对话（没有索引只是慢），具体缺哪条由 xi doctor 报。
      try {
        await ensureIndexes(db, log);
      } catch (error) {
        log.warn(`建索引失败（不影响对话）：${String(error)}`);
      }
      // 合并库（记忆 + 经历）要的两个索引：经历条目的稳定键 + 按时间翻
      try {
        await ensureExperienceIndexes(messages);
      } catch (error) {
        log.warn(`建经历索引失败（不影响对话）：${String(error)}`);
      }
      const [{ n: mc }, { n: mm }] = await Promise.all([
        messages.countDocuments().then((n) => ({ n })),
        memories.countDocuments().then((n) => ({ n })),
      ]);
      log.info(`Mongo 已连接 ${cfg.dbName}：messages=${mc} memories=${mm}`);
    } catch (error) {
      ready = false;
      log.warn(`Mongo 连接失败（记忆暂不可用，静默降级）：${String(error)}`);
    }
  };

  /**
   * 从合并库翻经历：最近 N 天，按时间倒序。
   * 只读、只给「她主动翻」那条路用（`experienceFromMongo=true` 才走）。
   */
  const listExperienceFromMongo = async (days, limit) => {
    if (!ready || !messages) return [];
    return queryExperience(messages, { days, limit });
  };

  /**
   * 刷新私聊缓存（失败保留旧值，绝不把空字符串盖上去）。
   *
   * 两份：`private` 是常规版（不带「最近原话」，历史里本来就有）；
   * `private|recent` 是给「会话刚开、历史还短」用的，多带最近几句原话，
   * 让她切主之后头几轮也接得上话。
   */
  const refreshNarrative = async () => {
    if (!ready || refreshing) return;
    refreshing = true;
    try {
      const text = await service.buildNarrative({ scope: 'private' });
      if (text) narrativeCache.set('private', text);
      const withRecent = await service.buildNarrative({
        scope: 'private',
        recentLimit: FRESH_SESSION_RECENT_TURNS,
      });
      if (withRecent) narrativeCache.set(`${RECENT_KEY_SUFFIX}private`, withRecent);
    } catch (error) {
      log.warn(`记忆缓存刷新失败（保留旧值）：${String(error)}`);
    } finally {
      refreshing = false;
    }
  };

  /**
   * 读记忆的公共过滤：只读自己的、没被取代的；群聊只读 group 可见的。
   *
   * 之前是 `find({})`：一个 owner 时看不出问题，多 owner 时会串号；
   * 被取代的旧说法也会被翻出来，等于「改口了还记得旧说法」；
   * 群里更会看到私聊的记忆——旧栈的硬规则是群里只注入 `visibility: 'group'`。
   */
  const memoryFilter = (scope = 'private') => memoryFilterFor(scope, String(cfg.ownerId ?? '').trim());

  const service = {
    /**
     * 某个场景要注入的记忆文本（同步读缓存，供 systemPrompt.context 使用）。
     * 没预热过的群场景返回空串——宁可这轮少一段，也不能把私聊内容带进群。
     *
     * @param {string} [scope] `private` / `group:<群号>`
     * @param {{withRecent?: boolean}} [options] 会话刚开、历史还短时传 `withRecent: true`
     */
    cachedNarrative(scope = 'private', options = {}) {
      const key = String(scope ?? 'private');
      // 带原话的那份只给「历史还空着」的会话；没有就退回常规版（宁少不多）
      if (options?.withRecent === true) {
        const recent = narrativeCache.get(`${RECENT_KEY_SUFFIX}${key}`);
        if (recent) return recent;
      }
      return narrativeCache.get(key) ?? '';
    },
    /** 从 sessionId 推场景（`private` / `group:<群号>`）——其他插件不用自己写正则 */
    scopeOfSession: (sessionId) => scopeOfSession(sessionId),
    isGroupScope: (scope) => isGroupScope(scope),
    refreshNarrative,
    /**
     * 嵌入一批文本（给别的插件做语义用，比如 `my_time` 按意思翻旧日子）。
     * 嵌入服务没起 / 失败一律返回 `null`，调用方自己退回关键词——不抛、不挡对话。
     */
    async embed(texts) {
      const list = (Array.isArray(texts) ? texts : [texts]).map((text) => String(text ?? ''));
      if (list.length === 0 || list.every((text) => !text.trim())) return null;
      try {
        return await embedTexts(list, { baseUrl: cfg.embedBaseUrl, model: cfg.embedModel });
      } catch (error) {
        log.debug?.(`嵌入失败（调用方会退回关键词）：${String(error)}`);
        return null;
      }
    },
    /** 按当前话题刷新缓存（主动想起：xi-dialog 收到消息时调它，语义召回当前话题） */
    async refreshForTopic(text, scope = 'private') {
      const topic = String(text ?? '').trim();
      if (!topic || !ready) return;
      const key = String(scope ?? 'private');
      try {
        // 不带「最近原话」：那几句会话历史里本来就有（20261106 去重）
        const next = await service.buildNarrative({ keyword: topic, semantic: true, limit: 6, scope: key });
        if (next) narrativeCache.set(key, next);
      } catch (error) {
        log.warn(`按话题刷新记忆失败（保留旧值）：${String(error)}`);
      }
    },

    get ready() {
      return ready;
    },
    /** 写记忆开没开（`remember` 工具据此说人话，而不是假装记上了） */
    get writeEnabled() {
      return cfg.writeEnabled === true;
    },
    /**
     * 写一条消息进 Mongo `messages`（与旧栈 MessageDraft 同字段）。
     * clientId 幂等：同一 clientId 重复写只留一份。
     */
    async appendMessage(draft) {
      if (!ready || !cfg.writeEnabled) return;
      if (!draft || !draft.sessionId || !draft.role) return;
      const clientId = draft.clientId ?? randomUUID();
      const doc = {
        ...draft,
        clientId,
        createdAt: draft.createdAt instanceof Date ? draft.createdAt : new Date(),
      };
      try {
        await messages.updateOne({ clientId }, { $setOnInsert: doc }, { upsert: true });
      } catch (error) {
        log.warn(`写消息失败（${clientId}）：${String(error)}`);
      }
    },

    /**
     * 落一条记忆：**同 key 更新，不覆盖历史**。
     *
     * 旧版是 `$setOnInsert`（只插不改）：他改口「现在喝拿铁了」，她还记着冰美式。
     * 现在照旧栈 `applyUpsertMemory`：内容变了留一版历史、重要度只增不减、
     * 里程碑只增、`supersedes` 真把旧条目标成被取代、关系档案满额只降级不删。
     *
     * 受 `writeEnabled` 保护：干跑期直接 return，一行都不写。
     */
    async saveMemory(item) {
      if (!ready || !cfg.writeEnabled) return;
      const ownerId = String(cfg.ownerId ?? '').trim();
      if (!ownerId || !item?.key || !item?.content) return;

      // 关联只留「真实存在且未被取代」的 key：模型可能写错/写过不存在的东西，
      // 注入时显示「和某某有关」会误导（旧栈 filterExistingKeys 同款）
      let relatedKeys;
      if (Array.isArray(item.relatedKeys) && item.relatedKeys.length > 0) {
        try {
          relatedKeys = await filterExistingKeys(memories, ownerId, item.relatedKeys, item.key);
        } catch {
          relatedKeys = undefined;
        }
      }

      try {
        const result = await writeMemory(memories, ownerId, item, {
          settings: { ...DEFAULT_PROMOTION, pinnedMax: Math.max(1, Number(cfg.pinnedMax ?? 50)) },
          relatedKeys,
          log,
        });
        if (result.created) log.debug(`新记一条：${item.key}（importance=${result.importance}）`);
        else log.debug(`更新记忆：${item.key}（importance=${result.importance}${result.versioned ? '，旧版进历史' : ''}${result.contradicts.length ? `，取代 ${result.contradicts.join('/')}` : ''}）`);
      } catch (error) {
        log.warn(`写记忆失败（${item.key}）：${String(error)}`);
      }
    },

    /**
     * 从一段对话提炼记忆并落库（第二层「提取」）。
     * @returns 落库条数；没内容 / 失败返回 0（调用方不依赖这个值决定行为）
     */
    async extractAndSave(conversation) {
      if (!ready || !cfg.writeEnabled) return 0;
      const text = String(conversation ?? '').trim();
      if (!text) return 0;

      const prompt = fs.existsSync(EXTRACT_PROMPT_FILE)
        ? fs.readFileSync(EXTRACT_PROMPT_FILE, 'utf8')
        : '';

      let output = '';
      try {
        output = await streamText(
          [
            { role: 'system', content: [{ type: 'text', text: prompt }] },
            { role: 'user', content: [{ type: 'text', text: text.slice(-4000) }] },
          ],
          {},
        );
      } catch (error) {
        log.warn(`记忆提取模型调用失败：${String(error)}`);
        return 0;
      }
      log.debug(`记忆提取模型流结束，输出 ${output.length} 字`);

      const items = parseMemoriesFromText(output);
      let saved = 0;
      for (const item of items) {
        await this.saveMemory(item);
        saved += 1;
      }
      if (saved > 0) log.info(`记忆提取：从对话提炼并写入 ${saved} 条`);
      else log.debug(`记忆提取：解析出 0 条；模型输出前 300 字：${output.slice(0, 300)}`);
      return saved;
    },

    /**
     * 自动提取入口：取最近私聊原话 → 拼成对话 → extractAndSave。
     * 带并发锁，同一时刻只跑一次；不足 2 条就不折腾。
     */
    async extractFromRecent() {
      if (!ready || !cfg.writeEnabled || extracting) {
        log.debug(`提取跳过：ready=${ready} writeEnabled=${cfg.writeEnabled} extracting=${extracting}`);
        return 0;
      }
      extracting = true;
      try {
        const recent = await this.recentMessages({ limit: 16, includeGroup: false });
        if (recent.length < 2) {
          log.debug(`自动提取跳过：最近私聊原话只有 ${recent.length} 条`);
          return 0;
        }
        const conv = recent
          .map((m) => `${m.role === 'assistant' ? '汐' : '他'}：${m.text}`)
          .join('\n');
        return await this.extractAndSave(conv);
      } catch (error) {
        log.warn(`自动提取失败：${String(error)}`);
        return 0;
      } finally {
        extracting = false;
      }
    },

    /** 取 [start, end) 内的私聊消息（含 clientId，供摘要存原文凭据） */
    async collectForDigest(start, end) {
      if (!ready) return [];
      const rows = await messages
        .find({
          sessionId: { $regex: '^private:' },
          createdAt: { $gte: start, $lt: end },
        })
        .sort({ createdAt: 1 })
        .limit(cfg.digestFetchWindow)
        .toArray();
      return rows
        .filter((r) => r.role === 'user' || r.role === 'assistant')
        .map((r) => ({
          sessionId: r.sessionId,
          role: r.role,
          content: r.content,
          createdAt: r.createdAt,
          clientId: r.clientId,
        }));
    },

    /** 把一段文本压成摘要（片 2 的模型调用，只收 text-delta） */
    async summarizeDigest(content, limit) {
      const prompt = fs.existsSync(DIGEST_PROMPT_FILE) ? fs.readFileSync(DIGEST_PROMPT_FILE, 'utf8') : '';
      return await summarizeText(content, limit, prompt, (messages) => streamText(messages, {}), cfg.digestInputMaxChars);
    },

    /**
     * 摘要 tick：补 L1 段（私聊一份）。
     * 生成失败游标不推进（下次重试，earlier 兜住）；消息不足并入下一段并记缺口。
     * 日卷/月卷/远期卷（片 4）与注入（片 3）不在这一步。
     */
    async digestTick() {
      if (!ready || !cfg.digestEnabled || digestRunning) return;
      const ownerId = String(cfg.ownerId ?? '').trim();
      if (!ownerId) return;
      digestRunning = true;
      try {
        const data = await digestStore.load(ownerId);
        const now = new Date();
        let changed = false;

        // 第一次只往回补 7 天，不尝试重摘一整年
        if (!data.cursorAt) {
          const from = new Date(now.getTime() - 7 * 86_400_000);
          data.cursorAt = segmentStartsAt(from).start.toISOString();
          changed = true;
        }

        for (let guard = 0; guard < 64; guard += 1) {
          const cursor = new Date(data.cursorAt ?? now.toISOString());
          const bounds = segmentStartsAt(cursor);
          if (bounds.end.getTime() > now.getTime()) break;

          const existing = data.segments.find((item) => item.key === bounds.key);
          if (existing) {
            data.cursorAt = bounds.end.toISOString();
            data.pendingFrom = null;
            subtractGap(data.gaps, new Date(existing.start), bounds.end);
            changed = true;
            continue;
          }

          const windowStart = data.pendingFrom ? new Date(data.pendingFrom) : bounds.start;
          const rows = await this.collectForDigest(windowStart, bounds.end);

          if (rows.length < cfg.digestMinMessages) {
            data.pendingFrom = windowStart.toISOString();
            data.cursorAt = bounds.end.toISOString();
            addGap(data.gaps, windowStart, bounds.end);
            changed = true;
            continue;
          }

          try {
            const text = await this.summarizeDigest(renderMessages(rows), cfg.digestSegmentChars);
            data.segments.push({
              key: bounds.key,
              start: windowStart.toISOString(),
              end: bounds.end.toISOString(),
              text,
              msgCount: rows.length,
              messageIds: rows
                .map((r) => r.clientId)
                .filter((id) => typeof id === 'string' && id.length > 0),
            });
            const quotes = pickQuotes(rows, 3);
            if (quotes.length > 0) {
              data.pendingReinject = [...(data.pendingReinject ?? []), { key: bounds.key, quotes }];
            }
            data.cursorAt = bounds.end.toISOString();
            data.pendingFrom = null;
            subtractGap(data.gaps, windowStart, bounds.end);
            changed = true;
            log.info(`对话摘要：${bounds.key} 已生成（${rows.length} 条 → ${text.length} 字）`);
          } catch (error) {
            log.warn(`对话摘要：${bounds.key} 生成失败，下次重试：${String(error)}`);
            break; // 游标不推进，earlier 继续兜住
          }
        }

        // ── 2. 日卷 → 3. 月卷 → 4. 远期卷 → 5. 保留 ──
        changed = (await this.buildDays(data, now)) || changed;
        changed = (await this.buildMonths(data, now)) || changed;
        changed = (await this.rollup(data)) || changed;
        changed = this.prune(data, now) || changed;

        if (changed) await digestStore.save(ownerId, data);
      } catch (error) {
        log.warn(`摘要 tick 失败：${String(error)}`);
      } finally {
        digestRunning = false;
      }
    },

    /** 日卷：按段起点日期分组，两段齐了才生成（并了段的按覆盖日期算）；今天还没过完不合并 */
    async buildDays(data, now) {
      const groups = new Map();
      for (const segment of data.segments ?? []) {
        const date = segment.key.slice(0, 10); // 段起点日期，不是 end（PM 段 end 落次日）
        const list = groups.get(date) ?? [];
        list.push(segment);
        groups.set(date, list);
      }
      let changed = false;
      for (const date of [...groups.keys()].sort()) {
        if (date === dayKey(now)) break; // 今天还没过完不合并
        const key = `day:${date}`;
        if ((data.days ?? []).some((item) => item.key === key)) continue;
        const segments = (groups.get(date) ?? []).sort(
          (a, b) => new Date(a.start).getTime() - new Date(b.start).getTime(),
        );
        if (segments.length === 0) continue;
        try {
          const text = await this.summarizeDigest(
            segments.map((item) => item.text).join('\n'),
            cfg.digestDayChars ?? 500,
          );
          data.days.push({
            key,
            date,
            text,
            msgCount: segments.reduce((sum, item) => sum + (item.msgCount ?? 0), 0),
          });
          changed = true;
        } catch (error) {
          log.warn(`对话摘要：日卷 ${date} 生成失败，下次重试：${String(error)}`);
        }
      }
      return changed;
    },

    /** 月卷：自然月结束后的第一次 tick 把该月日卷合并成一张 */
    async buildMonths(data, now) {
      const groups = new Map();
      for (const day of data.days ?? []) {
        const month = day.date.slice(0, 7);
        const list = groups.get(month) ?? [];
        list.push(day);
        groups.set(month, list);
      }
      let changed = false;
      for (const month of [...groups.keys()].sort()) {
        if (month === monthKey(now)) continue; // 本月没结束不合并
        const key = `month:${month}`;
        if ((data.months ?? []).some((item) => item.key === key)) continue;
        const days = (groups.get(month) ?? []).sort((a, b) => a.date.localeCompare(b.date));
        if (days.length === 0) continue;
        try {
          const text = await this.summarizeDigest(
            days.map((item) => item.text).join('\n'),
            cfg.digestMonthChars ?? 1000,
          );
          data.months.push({
            key,
            month,
            text,
            msgCount: days.reduce((sum, item) => sum + (item.msgCount ?? 0), 0),
          });
          changed = true;
        } catch (error) {
          log.warn(`对话摘要：月卷 ${month} 生成失败，下次重试：${String(error)}`);
        }
      }
      return changed;
    },

    /** 远期卷：月卷超 6 张合并最老 6 张，远期卷超 2 张再合并最老 2 张 */
    async rollup(data) {
      let changed = false;
      while ((data.months ?? []).length > MONTH_KEEP) {
        const oldest = [...data.months]
          .sort((a, b) => a.month.localeCompare(b.month))
          .slice(0, MONTH_KEEP);
        try {
          const text = await this.summarizeDigest(
            oldest.map((item) => `${item.month}：${item.text}`).join('\n'),
            cfg.digestRollupChars ?? 1500,
          );
          data.rollups.push({
            key: `roll:${oldest[0]?.month ?? ''}~${oldest[oldest.length - 1]?.month ?? ''}`,
            start: oldest[0]?.month ?? '',
            end: oldest[oldest.length - 1]?.month ?? '',
            text,
          });
          const used = new Set(oldest.map((item) => item.key));
          data.months = data.months.filter((item) => !used.has(item.key));
          changed = true;
        } catch (error) {
          log.warn(`对话摘要：远期卷合并失败，下次重试：${String(error)}`);
          break;
        }
      }
      while ((data.rollups ?? []).length > ROLLUP_KEEP) {
        const oldest = data.rollups.slice(0, 2);
        try {
          const text = await this.summarizeDigest(oldest.map((item) => item.text).join('\n'), cfg.digestRollupChars ?? 1500);
          data.rollups = [
            {
              key: `roll:${oldest[0]?.start ?? ''}~${oldest[1]?.end ?? ''}`,
              start: oldest[0]?.start ?? '',
              end: oldest[1]?.end ?? '',
              text,
            },
            ...data.rollups.slice(2),
          ];
          changed = true;
        } catch (error) {
          log.warn(`对话摘要：远期卷二次合并失败，下次重试：${String(error)}`);
          break;
        }
      }
      return changed;
    },

    /** 保留策略：段 7 天、日卷 keepDays；月卷/远期卷超限只告警不删（合并没成功就保留） */
    prune(data, now) {
      let changed = false;
      const segmentLine = now.getTime() - SEGMENT_KEEP_DAYS * 86_400_000;
      const segments = (data.segments ?? []).filter((item) => new Date(item.end).getTime() >= segmentLine);
      if (segments.length !== (data.segments ?? []).length) {
        data.segments = segments;
        changed = true;
      }
      const dayLine = now.getTime() - (cfg.digestKeepDays ?? 90) * 86_400_000;
      const keptDays = (data.days ?? []).filter(
        (item) => new Date(`${item.date}T00:00:00`).getTime() >= dayLine,
      );
      if (keptDays.length !== (data.days ?? []).length) {
        data.days = keptDays;
        changed = true;
      }
      if ((data.months ?? []).length > MONTH_KEEP) {
        log.warn(`对话摘要：月卷 ${data.months.length} 张（上限 ${MONTH_KEEP}），合并未成功，先保留不删`);
      }
      if ((data.rollups ?? []).length > ROLLUP_KEEP) {
        log.warn(`对话摘要：远期卷 ${data.rollups.length} 张（上限 ${ROLLUP_KEEP}），二次合并未成功，先保留不删`);
      }
      return changed;
    },

    /** 读摘要注入文本 + 待回灌的关键原话（片 3：注入） */
    async readDigest() {
      if (!cfg.digestEnabled) return { text: '', reinject: [] };
      const ownerId = String(cfg.ownerId ?? '').trim();
      if (!ownerId) return { text: '', reinject: [] };
      try {
        const data = await digestStore.load(ownerId);
        const text = formatDigest(data, {
          enabled: true,
          maxChars: cfg.digestMaxChars,
          segmentChars: cfg.digestSegmentChars,
        });
        const reinject = (data.pendingReinject ?? []).flatMap((item) => item.quotes ?? []);
        // 关键原话读走即清（下一轮不再重复注入）
        if (data.pendingReinject?.length) {
          data.pendingReinject = [];
          await digestStore.save(ownerId, data).catch(() => undefined);
        }
        return { text, reinject };
      } catch (error) {
        log.debug(`读摘要失败，本轮不注入：${String(error)}`);
        return { text: '', reinject: [] };
      }
    },

    /**
     * 翻到旧事附「那天你的心情」（桥接 xi-persona，心情没接就返回空）。
     * 由 xi-tools-memory 的 memory_recall 调用。
     */
    async buildMoodContext(times, mode) {
      try {
        const persona = ctx.get?.('xiPersona', false);
        if (!persona?.buildMoodContext) return '';
        return await persona.buildMoodContext(times, mode);
      } catch (error) {
        log.debug(`附心情失败（静默）：${String(error)}`);
        return '';
      }
    },

    /** 读到点且未追问过的 followup（旧栈 listDueFollowUps） */
    async listDueFollowUps(limit = cfg.dueMaxItems) {
      if (!ready) return [];
      const ownerId = String(cfg.ownerId ?? '').trim();
      if (!ownerId) return [];
      const rows = await memories
        .find({
          ownerId,
          type: 'followup',
          dueAt: { $lte: new Date() },
          askedAt: { $exists: false },
          superseded: { $ne: true },
        })
        .sort({ dueAt: 1 })
        .limit(Math.max(1, limit))
        .toArray();
      return rows.map((r) => ({ key: r.key, content: r.content, dueAt: r.dueAt, createdAt: r.createdAt }));
    },

    /** 标记已问过（写操作，受 writeEnabled 保护：迁移期 dry-run 不动真实记忆） */
    async markFollowUpAsked(key) {
      if (!ready || !cfg.writeEnabled) return;
      const ownerId = String(cfg.ownerId ?? '').trim();
      if (!ownerId) return;
      await memories.updateOne({ ownerId, key }, { $set: { askedAt: new Date() } });
    },

    /**
     * 到点的事：查 followup → 拼块 → 写进块的才标「问过」。
     * 读不到/出错一律返回空串——注入失败不能影响对话（旧栈 dueBrief）。
     */
    async dueBrief() {
      if (!cfg.followupInject) return '';
      const now = Date.now();
      try {
        const followups = await this.listDueFollowUps(cfg.dueMaxItems);
        const block = buildDueBlock({
          todos: [],
          followups: followups.map((item) => ({
            key: item.key,
            content: item.content,
            dueAt: item.dueAt instanceof Date ? item.dueAt.getTime() : now,
            createdAt: item.createdAt instanceof Date ? item.createdAt.getTime() : now,
          })),
          now,
          maxItems: cfg.dueMaxItems,
          maxChars: cfg.dueMaxChars,
          windowDays: cfg.dueWindowDays,
        });
        if (block.usedFollowUpKeys.length > 0) {
          for (const key of block.usedFollowUpKeys) {
            await this.markFollowUpAsked(key).catch(() => undefined);
          }
        }
        return block.text;
      } catch {
        return '';
      }
    },

    /** 记一次经历（她自己做过什么）；同时给偏好一个「行为信号」（一天最多一次） */
    noteExperience(entry) {
      const row = experience.note(entry);
      if (!row) return null;
      try {
        const pref = ctx.get?.('xiPreferences', false);
        if (pref?.noteBehavior) {
          /*
           * 经历 → 喜好：映射在 `lib/experience.js` 的 `preferenceSignalOf`（可离线测）。
           * 玩手机 / 三个游戏的步长很小（`playPrefStep`，默认 0.2）：天天玩也得五天才算
           * 「喜欢」，之前只算「有点意思」——不让她变成只会玩手机 / 只会玩游戏。
           */
          const info = preferenceSignalOf(row, cfg.playPrefStep);
          if (info) {
            pref.noteBehavior(info.key, info.kind, {
              at: new Date(row.at),
              ...(info.step !== undefined ? { step: info.step } : {}),
            });
          }
        }
      } catch {
        /* 偏好没接上就只记经历 */
      }
      /*
       * 合并库（B2 双写）：读路径还是 `data/experience/*.jsonl`，这里只多写一份到 Mongo。
       * 异步、不 await —— `noteExperience` 是同步接口，调用方「做完事就返回」，不该被数据库拖住；
       * 写失败也只 warn：jsonl 那份还在，读不出问题。
       */
      if (ready && cfg.writeEnabled && messages) {
        void insertExperience(messages, row).catch((error) =>
          log.warn(`写经历到合并库失败（jsonl 那份还在）：${String(error)}`),
        );
      }
      return row;
    },
    /** 最近 N 天的经历明细（调试 / 复盘用） */
    recentExperience(days = 7, limit = 100) {
      return experience.recent(days, { limit });
    },
    /** 最近 N 天的经历概览（注入用，不含明细） */
    experienceSummary(days = 7) {
      return experience.summary(days);
    },
    /** 最近 N 天经历的「人话明细」（她自己翻 / 工具用）；开关打开就读合并库 */
    async experienceLines(days = 7, limit = 8) {
      if (cfg.experienceFromMongo === true && ready) {
        try {
          const rows = await listExperienceFromMongo(days, limit);
          return formatExperienceLines(
            rows.map((doc) => ({
              at: String(doc?.atText ?? doc?.at ?? ''),
              kind: String(doc?.kind ?? ''),
              title: String(doc?.title ?? ''),
              ...(doc?.detail ? { detail: String(doc.detail) } : {}),
            })),
            { limit, detailMax: 80 },
          );
        } catch (error) {
          // 合并库读不到就退回旧路：翻旧事不该因为数据库抽风变成「没做过什么」
          log.warn(`从合并库翻经历失败，改读本地文件：${String(error)}`);
        }
      }
      return formatExperienceLines(experience.recent(days, { limit }), { limit, detailMax: 80 });
    },
    /** 周末「想不想写两句」的素材（没经历返回空串，不硬让她复盘） */
    weeklyReviewText(days = 7, options = {}) {
      return formatWeeklyNudge(experience.summary(days), options);
    },

    /** 规模概览 */
    async stats() {
      if (!ready) return { ready: false };
      return {
        ready: true,
        db: cfg.dbName,
        messages: await messages.countDocuments(),
        memories: await memories.countDocuments(),
      };
    },

    /**
     * 最近原话（跨会话语义：不传 sessionId 就按场景取）。
     *
     * 场景很关键：私聊只看 `^private:`（群聊内容不进口），
     * **群聊只看这个群**（绝不能把私聊原话带进群）。
     *
     * @param {{limit?: number, chars?: number, windowH?: number, sessionId?: string, scope?: string, includeGroup?: boolean}} options
     */
    async recentMessages(options = {}) {
      if (!ready) return [];
      const limit = options.limit ?? cfg.recentTurns;
      const windowH = options.windowH ?? cfg.recentWindowH;
      const filter = {};
      if (options.sessionId) filter.sessionId = options.sessionId;
      else if (options.includeGroup === true) {
        /* 旧调用方（提取/摘要之外的统计）显式要全量时保留这条口子 */
      } else {
        Object.assign(filter, messageFilterFor(options.scope ?? 'private'));
      }
      if (windowH > 0) filter.createdAt = { $gte: new Date(Date.now() - windowH * 3600_000) };

      const rows = await messages.find(filter).sort({ createdAt: -1 }).limit(limit).toArray();
      const ordered = rows.reverse().map((row) => ({
        role: row.role === 'assistant' ? 'assistant' : 'user',
        text: String(row.content ?? '').trim(),
        at: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt ?? ''),
        sessionId: row.sessionId ?? '',
      }));

      // 字数上限：从最老的截
      const cap = options.chars ?? cfg.recentChars;
      let total = 0;
      const kept = [];
      for (let i = ordered.length - 1; i >= 0; i -= 1) {
        total += ordered[i].text.length;
        if (total > cap && kept.length > 0) break;
        kept.unshift(ordered[i]);
      }
      return kept;
    },

    /**
     * 关键词 / 重要性取记忆。
     * 20261101 优化：原来整句做 regex 子串，中文多字短语几乎命中不了。
     * 改成「分词 → 按命中词数打分 → 命中多者优先，其次重要性、再次时间」，
     * 更接近人「想起」的直觉：沾边的词越多越像那件事。
     */
    async searchMemories(keyword, limit = cfg.memoryTopK, scope = 'private') {
      if (!ready) return [];
      const word = String(keyword ?? '').trim();
      const cap = Math.max(1, Math.min(50, limit));
      const rows = await memories
        .find(memoryFilter(scope))
        .sort({ importance: -1, createdAt: -1 })
        .limit(200)
        .toArray();

      const toDoc = (row, score) => ({
        key: row.key ?? '',
        content: row.content ?? '',
        importance: row.importance ?? 0,
        type: row.type ?? '',
        tags: row.tags ?? [],
        at: row.createdAt instanceof Date ? row.createdAt.toISOString().slice(0, 10) : String(row.createdAt ?? ''),
        createdAt: row.createdAt instanceof Date ? row.createdAt : undefined,
        score,
      });

      if (!word) return rows.slice(0, cap).map((row) => toDoc(row, 0));

      const tokens = tokenize(word);
      const scored = rows.map((row) => {
        const hay = `${row.key ?? ''} ${row.content ?? ''} ${(row.tags ?? []).join(' ')}`.toLowerCase();
        const hits = tokens.filter((token) => hay.includes(token.toLowerCase())).length;
        return { row, score: hits };
      });

      scored.sort(
        (a, b) =>
          b.score - a.score ||
          (b.row.importance ?? 0) - (a.row.importance ?? 0) ||
          (b.row.createdAt?.getTime?.() ?? 0) - (a.row.createdAt?.getTime?.() ?? 0),
      );

      const top = scored.filter((item) => item.score > 0).slice(0, cap).map((item) => toDoc(item.row, item.score));
      // 一个词都没撞上时，退回按重要性给，并让调用方知道「只是可能相关」
      if (top.length === 0) {
        return rows
          .slice(0, Math.min(5, cap))
          .map((row) => ({ ...toDoc(row, 0), vague: true }));
      }
      return top;
    },

    /**
     * 语义重排版召回（路线图第 2 条）：先按重要性粗筛 40 条，再把 query 和候选一起嵌入，
     * 按余弦相似度取前 K。嵌入服务不可用时退回纯关键词，不挡对话。
     */
    async searchMemoriesSemantic(keyword, limit = cfg.memoryTopK, scope = 'private') {
      if (!ready) return [];
      const word = String(keyword ?? '').trim();
      if (!word) return this.searchMemories(word, limit, scope);

      const candidates = await memories
        .find(memoryFilter(scope))
        .sort({ importance: -1, createdAt: -1 })
        .limit(40)
        .toArray();
      if (candidates.length === 0) return [];

      try {
        const docs = candidates.map((row) => ({ text: `${row.key ?? ''} ${row.content ?? ''}`, row }));
        const [queryVec] = await embedTexts([word], { baseUrl: cfg.embedBaseUrl, model: cfg.embedModel });
        const docVecs = await embedTexts(docs.map((d) => d.text), {
          baseUrl: cfg.embedBaseUrl,
          model: cfg.embedModel,
        });
        const ranked = docs
          .map((doc, i) => ({ doc, score: cosine(queryVec, docVecs[i]) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, Math.max(1, Math.min(50, limit)));
        return ranked.map(({ doc, score }) => ({
          key: doc.row.key ?? '',
          content: doc.row.content ?? '',
          importance: doc.row.importance ?? 0,
          type: doc.row.type ?? '',
          tags: doc.row.tags ?? [],
          at: doc.row.createdAt instanceof Date ? doc.row.createdAt.toISOString().slice(0, 10) : String(doc.row.createdAt ?? ''),
          createdAt: doc.row.createdAt instanceof Date ? doc.row.createdAt : undefined,
          score: Number(score.toFixed(3)),
        }));
      } catch (error) {
        log.warn(`语义召回失败，退回关键词：${String(error)}`);
        return this.searchMemories(word, limit, scope);
      }
    },

    /**
     * 画像类记忆（她「认识他」的底子）。
     * 不含 pinned：关系档案单独一块注入，避免同一件事说两遍。
     */
    async profileMemories(limit = 12, scope = 'private') {
      if (!ready) return [];
      const rows = await memories
        .find({
          ...memoryFilter(scope),
          pinned: { $ne: true },
          $or: [{ type: 'profile' }, { tags: '画像' }, { importance: { $gte: 4 } }],
        })
        .sort({ importance: -1, createdAt: -1 })
        .limit(Math.max(1, Math.min(50, limit)))
        .toArray();
      return rows.map((row) => ({ key: row.key ?? '', content: row.content ?? '', importance: row.importance ?? 0 }));
    },

    /** 按 key 取一条（含历史版本），供自检 / 以后「她想起以前怎么说」用 */
    async getMemory(key) {
      if (!ready) return null;
      const ownerId = String(cfg.ownerId ?? '').trim();
      if (!ownerId || !key) return null;
      return await memories.findOne({ ownerId, key: String(key) });
    },

    /**
     * 关系档案（pinned）：每轮全量带上的「你们之间的东西」。
     * 称呼、约定、纪念日、共同经历、雷区——这些被普通记忆挤掉，关系就断了。
     */
    async pinnedMemories(limit = 12, scope = 'private') {
      if (!ready) return [];
      const rows = await memories
        .find({ ...memoryFilter(scope), pinned: true })
        .sort({ milestone: -1, importance: -1, updatedAt: -1 })
        .limit(Math.max(1, Math.min(50, limit)))
        .toArray();
      return rows.map((row) => ({
        key: row.key ?? '',
        content: row.content ?? '',
        importance: row.importance ?? 0,
        milestone: row.milestone === true,
      }));
    },

    /**
     * 她自己的看法（type=opinion）：不是「关于他的事实」，是她怎么想。
     * 按重要度取，不看时间——观点本来就该长期成立。
     */
    async opinionMemories(limit = 6, scope = 'private') {
      if (!ready) return [];
      const rows = await memories
        .find({ ...memoryFilter(scope), type: 'opinion', importance: { $gte: 3 } })
        .sort({ importance: -1, updatedAt: -1 })
        .limit(Math.max(1, Math.min(30, limit)))
        .toArray();
      return rows.map((row) => ({ key: row.key ?? '', content: row.content ?? '', importance: row.importance ?? 0 }));
    },

    /**
     * 人话版：把事实揉成句子，不摆「key：value」的条目清单。
     * 供 `xi-context` 每轮注入（迁移文档「十点五 人味验收」第 1 条）。
     *
     * 场景：私聊带全部 + 摘要 + 到点的事；群聊只带 `visibility: 'group'` 的记忆与本群原话，
     * **不注入摘要、不注入到点的事**（那是她和橘子之间的私事）。
     *
     * **「最近你们说的（原话）」默认不给**（20261106）：这几句在会话历史里本来就有，
     * 再抄进快照就是双份——而且每来一句新话快照就变一次，等于每轮往历史里钉一条。
     * 只有「会话刚开、历史还短」时才需要它把话接上，由 `xi-context` 用带原话的那份缓存决定。
     * `recentLimit <= 0` 时**不查库**（Mongo 的 `.limit(0)` 会返回全部，不是空）。
     *
     * @param {{keyword?: string, limit?: number, recentLimit?: number, semantic?: boolean, scope?: string}} options
     */
    async buildNarrative(options = {}) {
      if (!ready) return '';
      const scope = String(options.scope ?? 'private');
      const group = isGroupScope(scope);
      const recentLimit = Math.max(0, Number(options.recentLimit ?? 0) || 0);
      const [profile, relation, opinions, recalled, recent, digest, due] = await Promise.all([
        // 画像类多取一点：宁可多给两条事实，也别让她「明明记得却说不出」（20261101 实测教训）
        this.profileMemories(options.limit ?? 10, scope),
        // 关系档案：称呼 / 约定 / 纪念日 / 雷区，每轮都带上
        this.pinnedMemories(10, scope),
        // 她自己的看法：不是「关于他的事实」
        this.opinionMemories(5, scope),
        options.semantic
          ? this.searchMemoriesSemantic(options.keyword, options.limit ?? 6, scope)
          : this.searchMemories(options.keyword, options.limit ?? 4, scope),
        recentLimit > 0 ? this.recentMessages({ limit: recentLimit, scope }) : Promise.resolve([]),
        group ? Promise.resolve({ text: '', reinject: [] }) : this.readDigest(),
        group ? Promise.resolve('') : this.dueBrief(),
      ]);

      const facts = [];
      const seenHead = new Set();
      for (const item of [...profile, ...recalled]) {
        const text = String(item.content ?? '').trim();
        if (!text) continue;
        const head = text.slice(0, 18);
        if (seenHead.has(head)) continue; // 近似重复的记忆只留一条
        seenHead.add(head);
        facts.push(/[。！？…]$/.test(text) ? text : `${text}。`);
      }

      const lines = [];
      if (facts.length) {
        lines.push('【我本来就知道的事】');
        lines.push(facts.slice(0, 10).join(''));
      }
      if (relation.length) {
        lines.push('【我们之间的】（这些我一直记着，不用他再提醒）');
        for (const item of relation.slice(0, 8)) {
          const text = String(item.content ?? '').trim();
          if (text) lines.push(`- ${item.milestone ? '★ ' : ''}${text}`);
        }
      }
      if (opinions.length) {
        lines.push('【我自己怎么想的】');
        for (const item of opinions.slice(0, 5)) {
          const text = String(item.content ?? '').trim();
          if (text) lines.push(`- ${text}`);
        }
        lines.push('（这些是我自己的看法，不是他说的；可以坚持，也可以改口）');
      }
      // 她自己的日子（群里不给：那是她的私事，也免得像在汇报）
      if (!group) {
        const recentDays = formatRecentDays(this.experienceSummary(7));
        if (recentDays) lines.push(recentDays);
      }
      if (due) {
        lines.push(due); // 【到点的事】块（含 header，整块独立）
      }
      if (recent.length || (digest?.reinject?.length ?? 0) > 0) {
        lines.push('【最近我们说的（原话）】');
        for (const item of recent) {
          const who = item.role === 'assistant' ? '我' : '他';
          const text = item.text.replace(/\s+/g, ' ').slice(0, 100);
          if (!text) continue;
          lines.push(`${who}：${text}`);
        }
        for (const quote of digest?.reinject ?? []) {
          lines.push(`（当时说过）${quote}`);
        }
      }
      if (digest?.text) {
        lines.push(digest.text); // 已带「【更早的对话·大概】」头
      }
      return lines.join('\n');
    },

    /**
     * 拼成一段「她本来就知道的事」，供注入上下文。
     * @param {{keyword?: string, recentLimit?: number, topK?: number}} options
     */
    async buildMemoryBlock(options = {}) {
      const [recalled, profile, recent] = await Promise.all([
        this.searchMemories(options.keyword, options.topK ?? cfg.memoryTopK),
        this.profileMemories(),
        this.recentMessages({ limit: options.recentLimit ?? cfg.recentTurns }),
      ]);

      const lines = [];
      if (profile.length) {
        lines.push('【我记得关于他的事】');
        for (const item of profile.slice(0, 8)) lines.push(`- ${item.key ? item.key + '：' : ''}${item.content}`);
      }
      if (recalled.length) {
        lines.push('【这会儿想起来的】');
        for (const item of recalled.slice(0, 8)) lines.push(`- ${item.key ? item.key + '：' : ''}${item.content}`);
      }
      if (recent.length) {
        lines.push('【最近说过的话（原话）】');
        for (const item of recent) {
          const who = item.role === 'assistant' ? '我' : '他';
          lines.push(`${who}：${item.text.replace(/\s+/g, ' ').slice(0, 120)}`);
        }
      }
      return lines.join('\n');
    },
  };

  /*
   * 记忆凝练（9.9 Reflection，照旧栈 src/memory/reflection.ts 等价搬迁）。
   *
   * 只在开关打开时才真正跑；`saveMemory` 本身受 writeEnabled 保护，
   * 所以干跑期就算跑起来也一行不写（多一层保险，与旧栈「凝练是锦上添花」一致）。
   */
  const reflectionPrompt = fs.existsSync(REFLECTION_PROMPT_FILE)
    ? fs.readFileSync(REFLECTION_PROMPT_FILE, 'utf8')
    : '';

  /**
   * 凝练的原料：最近更新的记忆（新的在前），排除凝练自己的产物。
   * @param {number} limit
   * @returns {Promise<Array<{key:string,content:string,type:string,updatedAt:number,createdAt:number}>>}
   */
  async function listMemoriesForReflection(limit) {
    if (!ready) return [];
    try {
      const rows = await memories
        .find(memoryFilter('private'))
        .sort({ updatedAt: -1 })
        .limit(Math.max(1, Math.min(200, limit)))
        .toArray();
      return rows
        .filter((row) => !isReflectionKey(String(row.key ?? '')))
        .map((row) => ({
          key: String(row.key ?? ''),
          content: String(row.content ?? ''),
          type: String(row.type ?? ''),
          updatedAt: Number(row.updatedAt instanceof Date ? row.updatedAt.getTime() : (row.updatedAt ?? 0)),
          createdAt: Number(row.createdAt instanceof Date ? row.createdAt.getTime() : (row.createdAt ?? 0)),
        }));
    } catch (error) {
      log.warn(`凝练取原料失败：${String(error)}`);
      return [];
    }
  }

  const reflection = createReflection({
    prompt: reflectionPrompt,
    config: {
      enabled: cfg.reflectionEnabled === true,
      days: Number(cfg.reflectionDays ?? 7),
      maxItems: Number(cfg.reflectionMaxItems ?? 40),
      maxChars: Number(cfg.reflectionMaxChars ?? 220),
      // 状态文件沿用旧栈默认 data/memory/reflection.json（切主后接着用，不另起一份）
      stateFile: path.join(
        core?.paths?.dataRoot ?? path.resolve(path.resolve(HERE, '../..'), 'data'),
        'memory',
        'reflection.json',
      ),
    },
    listRecent: listMemoriesForReflection,
    save: async (item) => {
      await service.saveMemory(item);
    },
    callModel: (messages) => streamText(messages, {}),
    logger: log,
  });

  let disposeService = null;
  try {
    disposeService = ctx.provide('xiMemory', service);
  } catch (error) {
    log.warn(`provide('xiMemory') 失败：${String(error)}`);
  }

  // ── 双向记忆：把「汐」会话里的对话写回 Mongo ─────────────────────
  // 覆盖两条入口：QQ（xi-dialog 建的 agent）与 dsh 界面（默认 preset=xi 的新会话）。
  // 两者都走 ctx.agents.create + preset xi，所以统一挂在这里，不需要两条链路各写一遍。
  // 默认 writeEnabled=false：迁移期只读，不污染她的真实记忆。
  ctx.on?.('session/event', (session, event) => {
    if (cfg.writeEnabled !== true) return;
    if (event?.type !== 'user/message' && event?.type !== 'assistant/message') return;
    try {
      const header = session?.header ?? session?.meta ?? {};
      const isXi = header?.agentPreset === 'xi' || session?.meta?.agentPreset === 'xi';
      if (!isXi) return;
      const msg = event.data?.message ?? event.data;
      // 只写真用户消息：注入的运行时上下文（"Current runtime context…"）source.kind 不是 'user'
      if (event.type === 'user/message' && msg?.source?.kind !== 'user') return;
      const content = extractTextBlocks(msg?.content).trim();
      if (!content) return;
      const role = event.type === 'user/message' ? 'user' : 'assistant';
      service.appendMessage({
        sessionId: String(session?.id ?? 'unknown'),
        role,
        content,
        clientId: `dsh:${msg.id ?? randomUUID()}`,
      });

      // 每攒够 extractEvery 条**私聊**用户消息，就自动提炼一次记忆（异步，不阻塞会话）。
      // 群里没被叫的消息也会落库，但那不是「他和她的对话」，不能拿来触发私聊提取。
      const sessionIdForExtract = String(session?.id ?? '');
      // 只从「他和她的对话」里提炼：她自己的时间（self）与群聊都不算
      const scopeForExtract = scopeOfSession(sessionIdForExtract);
      if (role === 'user' && scopeForExtract === 'private' && cfg.extractEvery > 0) {
        userTurnsSinceExtract += 1;
        if (userTurnsSinceExtract >= cfg.extractEvery) {
          userTurnsSinceExtract = 0;
          service.extractFromRecent().catch(() => undefined);
        }
      }
    } catch (error) {
      log.warn(`会话写回失败：${String(error)}`);
    }
  });

  ctx.on?.('dispose', async () => {
    try {
      if (typeof disposeService === 'function') disposeService();
    } catch {
      /* 忽略 */
    }
    /*
     * 关闭 Mongo 连接，**并且要等它关完**，但最多等 2 秒。
     *
     * 之前是同步回调里 fire-and-forget 地 close()，dsh 更新时要求「优雅退出」，
     * Mongo 的 socket 还活着 → 进程退不掉 → 报
     * `Host did not complete graceful task teardown (graceful deadline exceeded true)`
     * （用户 20261102 截图：dsh 更新被拒）。
     *
     * 但也不能无限等：`client.close()` 在连接异常时可能要 5 秒（serverSelectionTimeout），
     * 反而会把 dsh 的 deadline 撑爆。所以给个 2 秒上限，超了就放弃。
     */
    try {
      log.info('[dispose] 正在关闭 Mongo 连接…');
      await Promise.race([
        Promise.resolve(client?.close?.()).catch(() => undefined),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 2000);
          t.unref?.();
        }),
      ]);
      log.info('[dispose] Mongo 已关闭');
    } catch (error) {
      log.warn(`[dispose] 关闭 Mongo 出错（忽略）：${String(error)}`);
    }
  });

  connect().then(async () => {
    /*
     * 本地嵌入服务（旧栈 src/index.ts:648 同款）：先探 11435，没在跑就拉 scripts/embed/start.cmd。
     * 不阻塞启动（fire-and-forget，最多后台等 12 秒）；起不来只 warn，
     * 语义召回安静退回关键词——不搬这一步的话，日志会一直刷「语义召回失败：fetch failed」。
     */
    if (cfg.embedAutoStart) {
      void ensureEmbedService({
        baseUrl: cfg.embedBaseUrl,
        repoRoot: core?.paths?.repoRoot ?? path.resolve(HERE, '../..'),
        logger: log,
        waitMs: 12_000,
      }).catch((error) => log.warn(`嵌入服务自启失败：${String(error)}`));
    }

    await refreshNarrative();
    // 每分钟刷新一次缓存：新消息 / 新记忆能及时出现，又不至于每轮都查库
    const timer = ctx.get?.('timer', false);
    const every = 60_000;
    if (timer?.setInterval) timer.setInterval(refreshNarrative, every);
    else {
      const handle = setInterval(refreshNarrative, every);
      handle.unref?.();
      ctx.on?.('dispose', () => clearInterval(handle));
    }

    // 摘要：启动 5s 后先补一次，之后按 digestIntervalMs 周期
    if (cfg.digestEnabled) {
      const digestEvery = Math.max(60_000, cfg.digestIntervalMs);
      const run = () => service.digestTick().catch(() => undefined);
      setTimeout(run, 5_000).unref?.();
      if (timer?.setInterval) timer.setInterval(run, digestEvery);
      else {
        const handle = setInterval(run, digestEvery);
        handle.unref?.();
        ctx.on?.('dispose', () => clearInterval(handle));
      }
    }

    // 记忆凝练（9.9）：启动先看一眼到没到周期，之后每小时看一次（旧栈 setInterval 每小时同款）
    if (cfg.reflectionEnabled) {
      await reflection.init();
      void reflection.maybeRun();
      const every = 60 * 60_000;
      if (timer?.setInterval) timer.setInterval(() => void reflection.maybeRun(), every);
      else {
        const handle = setInterval(() => void reflection.maybeRun(), every);
        handle.unref?.();
        ctx.on?.('dispose', () => clearInterval(handle));
      }
      log.info(`记忆凝练已启用（每 ${cfg.reflectionDays} 天一条，一条最多 ${cfg.reflectionMaxChars} 字）`);
    }
  });

  log.info(`xi-memory 已加载（db=${cfg.dbName} 原话窗口=${cfg.recentTurns}条/${cfg.recentChars}字/${cfg.recentWindowH}h）`);
}



