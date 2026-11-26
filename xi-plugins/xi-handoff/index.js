// @ts-check
/**
 * xi-handoff —— 会话滚动（B 方案）Phase 1：交接块 + 旧会话召回
 *
 * 这一版**不动 QQ/UI 入口**，只做两件可离线验证的事：
 *   1. `xiHandoff.buildHandoff()`：给 Phase 2 的“新会话第一条”折一段结构化交接；
 *   2. `recall_past` 工具：按关键词翻旧会话原话，摘要没写到的能自己找。
 *
 * 默认 `enabled=false`：Phase 1 先不把工具暴露给线上，等交接/召回测过再开。
 *
 * 旧会话只允许私聊 / UI 主会话（`xi-main*`、`private:<橘子>`、`session-*`），
 * 群聊、`self:`、子代理一律不翻——避免把别人的私聊或群内容带出来。
 */
import z from '@deepseek-ai/schemastery';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { allowedRecallSession, buildHandoff, clip, formatRecall } from './lib/handoff.js';
import { createSessionMap } from './lib/session-map.js';
import { createHandoffMarkers } from './lib/marker.js';
import { createSessionRoller, wrapHandoff } from './lib/rolling.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const name = 'xi-handoff';

export const inject = ['xiCore', 'tools'];

export const Config = z.object({
  enabled: z.boolean().default(false).description('开旧会话召回；Phase 2 接滚动后再开'),
  recallDays: z.number().default(90).description('recall_past 默认往回翻多少天'),
  recallSessions: z.number().default(40).description('一次最多看多少条旧会话（防重）'),
  recallLimit: z.number().default(8).description('recall_past 最多返回几条原话'),
  handoffMaxChars: z.number().default(1400).description('交接块字数上限'),
  rollover: z.boolean().default(true).description('会话滚动 Phase 2a：到点自动换一条 dsh 会话，并把旧会话归档（20261125 默认开）'),
  rolloverThreshold: z.number().default(0.7).description('上下文用到多少比例就换会话（橘子定 70%）'),
  rolloverMaxAgeDays: z.number().default(45).description('单条会话最长放多少天（橘子定 45 天）'),
  rolloverMonthBoundary: z.boolean().default(true).description('跨自然月也换一条（顺带按月归档）'),
});

const DEFAULTS = {
  enabled: false,
  recallDays: 90,
  recallSessions: 40,
  recallLimit: 8,
  handoffMaxChars: 1400,
  rollover: true,
  rolloverThreshold: 0.7,
  rolloverMaxAgeDays: 45,
  rolloverMonthBoundary: true,
};

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (text) => ctx.logger?.info?.(`[xi-handoff] ${text}`),
    warn: (text) => ctx.logger?.warn?.(`[xi-handoff] ${text}`),
    debug: (text) => ctx.logger?.debug?.(`[xi-handoff] ${text}`),
  };
  const ownerQq = Number(core?.ownerQq ?? 0) || 0;

  /** 当前这一轮（群 / 别人私聊 / 她自己）——用来挡住不该翻的场景 */
  const currentTurn = () => {
    try {
      return ctx.get?.('xiTurn', false)?.get?.() ?? (globalThis)[Symbol.for('xi.turn')]?.get?.() ?? null;
    } catch {
      return null;
    }
  };

  /** 旧会话索引（没装就只说没有，不崩） */
  const queryService = () => {
    try {
      return ctx.get?.('sessionQuery', false) ?? null;
    } catch {
      return null;
    }
  };

  const readRecent = async (limit = 12) => {
    try {
      const mem = ctx.get?.('xiMemory', false);
      if (!mem?.recentMessages) return [];
      const rows = await mem.recentMessages({ scope: 'private', limit });
      return Array.isArray(rows) ? rows : [];
    } catch (error) {
      log.debug?.(`读最近原话失败（当没有）：${String(error)}`);
      return [];
    }
  };

  const readMemoryText = async () => {
    try {
      const mem = ctx.get?.('xiMemory', false);
      if (!mem) return '';
      if (typeof mem.buildNarrative === 'function') {
        return String((await mem.buildNarrative({ scope: 'private', recentLimit: 6, limit: 8 })) ?? '');
      }
      return String(mem.cachedNarrative?.('private') ?? '');
    } catch (error) {
      log.debug?.(`读记忆块失败（当没有）：${String(error)}`);
      return '';
    }
  };

  /** 上一段的标题 / 起始时间（有索引就查，没有就只给 id） */
  const previousInfo = async (sessionId) => {
    const id = String(sessionId ?? '').trim();
    if (!id) return null;
    const sq = queryService();
    if (!sq) return { id };
    try {
      const list = typeof sq.listSessions === 'function' ? await sq.listSessions() : [];
      const record = (Array.isArray(list) ? list : []).find((entry) => String(entry?.header?.id ?? '') === id);
      let title = '';
      try {
        const snapshot = await sq.readTitle?.(id);
        title = String(snapshot?.title ?? '');
      } catch {
        /* 标题没有就算了 */
      }
      return { id, ...(record?.header?.createdAt ? { createdAt: Number(record.header.createdAt) } : {}), ...(title ? { title } : {}) };
    } catch (error) {
      log.debug?.(`查上一段失败（只给 id）：${String(error)}`);
      return { id };
    }
  };

  /** 翻旧会话：只返回命中片段，不返回整段会话 */
  const recall = async (query, options = {}) => {
    const text = String(query ?? '').trim();
    if (!text) return '要翻什么？给个关键词。';
    const sq = queryService();
    if (!sq?.listSessions) return '现在没有旧会话索引，翻不了。';
    const turn = currentTurn();
    if (turn?.isGroup) return '群里不翻旧私聊。';
    if (turn && ownerQq > 0 && Number(turn.speakerQq) !== ownerQq) return '这段旧私聊只给橘子翻。';

    const days = Math.max(1, Math.min(3650, Number(options.days) || cfg.recallDays));
    const limit = Math.max(1, Math.min(12, Number(options.limit) || cfg.recallLimit));
    const cutoff = Date.now() - days * 86_400_000;
    let records = [];
    try {
      records = await sq.listSessions();
    } catch (error) {
      return `旧会话列表读不出来：${String(error?.message ?? error)}`;
    }
    const sessions = (Array.isArray(records) ? records : [])
      .filter((record) => {
        const id = String(record?.header?.id ?? '');
        const at = Number(record?.header?.createdAt ?? 0);
        if (!id || (at > 0 && at < cutoff)) return false;
        if (turn?.sessionId && id === String(turn.sessionId)) return false;
        return allowedRecallSession(id, ownerQq);
      })
      .sort((a, b) => Number(b?.header?.createdAt ?? 0) - Number(a?.header?.createdAt ?? 0))
      .slice(0, Math.max(1, Number(cfg.recallSessions) || 40));

    if (sessions.length === 0) return `旧会话里没找到「${clip(text, 60)}」可翻的记录。`;

    const hits = [];
    for (const record of sessions) {
      const sessionId = String(record?.header?.id ?? '');
      if (!sessionId) continue;
      try {
        const page = await sq.searchEvents({ sessionId, query: text, limit: 2 });
        for (const hit of page?.items ?? []) {
          hits.push({
            sessionId,
            time: Number(hit?.time ?? 0),
            type: String(hit?.type ?? ''),
            snippet: String(hit?.snippet ?? ''),
          });
        }
      } catch (error) {
        log.debug?.(`翻 ${sessionId} 失败（跳过）：${String(error)}`);
      }
      if (hits.length >= limit) break;
    }

    hits.sort((a, b) => b.time - a.time);
    return formatRecall({ query: text, hits: hits.slice(0, limit) });
  };

  const service = /** @type {any} */ ({
    get enabled() {
      return cfg.enabled === true;
    },
    recall,
    buildHandoff: async (input = {}) => {
      const [memory, recent, previous] = await Promise.all([
        readMemoryText(),
        readRecent(12),
        input.previousSessionId ? previousInfo(input.previousSessionId) : null,
      ]);
      const ownBrief = (() => {
        try {
          return ctx.get?.('xiOwnTime', false)?.selfBrief?.() ?? null;
        } catch {
          return null;
        }
      })();
      const selfRecent = String(input.selfRecent ?? ownBrief?.text ?? '').trim();
      return buildHandoff({
        previous,
        recent: recent.map((row) => ({ role: row?.role, text: row?.text, at: row?.at })),
        memory,
        openItems: input.openItems ?? [],
        selfRecent,
        maxChars: input.maxChars ?? cfg.handoffMaxChars,
      });
    },
  });

  /*
   * Phase 2a 的接线骨架：映射 / 交接标记 / 滚动判断三件都在这边，
   * `xi-dialog` 只在开 agent 前问一句「这条基础会话现在落到哪个 id」、轮末问一句「该不该换」。
   * 默认 `rollover=false` 时 service.session 是 null，xi-dialog 退化成原样（一行行为都不变）。
   */
  const dataRoot = String(core?.paths?.dataRoot ?? path.resolve(HERE, '../../data'));
  const handoffDir = path.join(dataRoot, 'handoff');
  const sessionMap = createSessionMap({ file: path.join(handoffDir, 'session-map.json'), logger: log });
  const markers = createHandoffMarkers({ dir: handoffDir, logger: log });
  const roller = createSessionRoller({
    map: sessionMap,
    markers,
    buildHandoff: (from) => service.buildHandoff({ previousSessionId: from }),
    /*
     * 20261125（橘子：「到一定大小自动归档，然后新建会话，QQ 的会话也接进去」）：
     * 换到新会话之后把旧的归档。归档 = 侧栏收起来 + 宿主 archived-session-gate
     * 不会再让它跑模型步，正合「旧的这段就别再续了」。
     */
    archive: async (sessionId) => {
      const registry = ctx.get?.('workspaceRegistry', false);
      if (!registry || typeof registry.archiveSession !== 'function') {
        throw new Error('拿不到 workspaceRegistry.archiveSession');
      }
      await registry.archiveSession(String(sessionId));
    },
    config: {
      threshold: cfg.rolloverThreshold,
      maxAgeDays: cfg.rolloverMaxAgeDays,
      monthBoundary: cfg.rolloverMonthBoundary,
    },
    logger: log,
  });
  service.session = cfg.rollover === true ? roller : null;
  service.wrapHandoff = wrapHandoff;
  service.rolloverEnabled = cfg.rollover === true;

  try {
    ctx.provide?.('xiHandoff', service);
  } catch (error) {
    log.warn(`xiHandoff 服务注册失败：${String(error)}`);
  }

  ctx.tools.register({
    name: 'recall_past',
    description:
      '翻旧会话原话：想起以前聊过的某件事、某个人、某个约定时用。返回带时间、会话 id 和原话片段；只翻私聊 / 你自己的主会话，群里不翻。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 80, description: '要翻的关键词 / 人名 / 事' },
        days: { type: 'integer', minimum: 1, maximum: 3650, description: '往回翻多少天，默认 90' },
        limit: { type: 'integer', minimum: 1, maximum: 12, description: '最多几条，默认 8' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      if (!cfg.enabled) return '翻旧会话还没开。';
      try {
        return await recall(args?.query, { days: args?.days, limit: args?.limit });
      } catch (error) {
        return `翻不了：${String(error?.message ?? error)}`;
      }
    },
  });

  log.info(
    `会话交接/召回已就绪（enabled=${cfg.enabled} / 默认翻 ${cfg.recallDays} 天 / 最多 ${cfg.recallSessions} 条旧会话 / ` +
      `滚动=${cfg.rollover === true ? `开（${Math.round(Number(cfg.rolloverThreshold) * 100)}% 或 ${cfg.rolloverMaxAgeDays} 天或跨月，换完归档旧的）` : '关'}）`,
  );
}