// @ts-check
/**
 * xi-insight —— 「这周她厚了没有」周视图的宿主入口（CLI 是 `week.mjs`）
 *
 * 旧栈 `npm run thick:week` 是个脚本；到了 dsh 这边，脚本还是脚本（`node xi-plugins/xi-insight/week.mjs`），
 * 这个插件只干两件事：
 *   1. 让这份能力在宿主里有名字、有配置（路径 / 库名都能在面板里改），而不是散落在环境变量里；
 *   2. 提供 `xiInsight` 服务，将来 UI 想直接把周视图显示出来时有地方取（现在没有消费者）。
 *
 * **不注册任何工具**——这是给橘子判断优先级用的，不是给她加一个要维护的指标（旧栈注释原话）。
 */
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { buildWeekView, renderWeekView } from './lib/week.js';
import { readMongo, readMoodState, readTraceDocs, snapshotsFor } from './lib/sources.js';

export const name = 'xi-insight';

export const Config = z.object({
  enabled: z.boolean().default(true).description('是否装配周视图服务（关掉只剩 CLI 能用）'),
  days: z.number().default(Number(process.env.INSIGHT_DAYS ?? 7)).description('默认回看几天'),
  tz: z
    .string()
    .default(process.env.INSIGHT_TZ || '')
    .description('按哪个时区分天（留空 = 本机时区；如 Asia/Shanghai）'),
  mongoUri: z
    .string()
    .default(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017')
    .description('读 messages / memories 用的连接串；连不上会降级'),
  dbName: z.string().default(process.env.MONGODB_DB || 'qq_bot').description('库名'),
  moodFile: z
    .string()
    .default(process.env.PERSONA_MOOD_STATE_FILE || 'data/persona/mood.json')
    .description('当前心情文件（相对仓库根）'),
  historyFile: z
    .string()
    .default(process.env.INSIGHT_MOOD_HISTORY || 'data/insight/mood-history.jsonl')
    .description('心情快照文件（相对仓库根）'),
  traceDir: z
    .string()
    .default(process.env.AGENT_TRACE_DIR || 'data/logs')
    .description('trace 目录（相对仓库根）'),
});

export const inject = ['xiCore'];

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-insight] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-insight] ${t}`),
  };

  const cfg = {
    enabled: true,
    days: 7,
    mongoUri: 'mongodb://127.0.0.1:27017',
    dbName: 'qq_bot',
    moodFile: 'data/persona/mood.json',
    historyFile: 'data/insight/mood-history.jsonl',
    traceDir: 'data/logs',
    ...(config ?? {}),
  };

  if (cfg.enabled === false) {
    log.info('周视图服务没装配（只有 CLI 可用）');
    return;
  }

  const repoRoot = String(core?.paths?.repoRoot ?? process.cwd());
  const abs = (/** @type {string} */ p) => (path.isAbsolute(p) ? p : path.join(repoRoot, p));

  /** 跑一次周视图，返回 { view, text, sources } */
  async function run(options = {}) {
    const days = Math.max(1, Number(options.days ?? cfg.days) || 7);
    const now = options.now instanceof Date ? options.now : new Date();
    const since = new Date(now.getTime() - days * 86_400_000);

    const traceDocs = await readTraceDocs(abs(String(cfg.traceDir)), since, now);
    const moodState = await readMoodState(abs(String(cfg.moodFile)));
    const tz = cfg.tz || undefined;
    const snapshots = await snapshotsFor(abs(String(cfg.historyFile)), moodState?.energy, since, { tz });

    const mongo = options.mongo === false
      ? null
      : await readMongo({
          uri: String(cfg.mongoUri),
          dbName: String(cfg.dbName),
          since,
          messageLimit: 2000,
          memoryLimit: 1000,
        });

    const view = buildWeekView({
      now,
      days,
      tz,
      traceDocs,
      messages: mongo?.messages ?? null,
      messagesTruncated: (mongo?.messages?.length ?? 0) >= 2000,
      memories: mongo?.memories ?? null,
      moodState,
      moodSnapshots: snapshots,
    });

    return { view, text: renderWeekView(view), sources: { trace: Boolean(traceDocs), mongo: Boolean(mongo) } };
  }

  try {
    ctx.provide?.('xiInsight', { run, render: renderWeekView, build: buildWeekView });
  } catch (error) {
    log.warn(`provide('xiInsight') 失败：${String(error)}`);
  }

  log.info(`周视图已就绪（days=${cfg.days}，CLI：node xi-plugins/xi-insight/week.mjs）`);
}