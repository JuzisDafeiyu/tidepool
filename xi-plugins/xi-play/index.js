// @ts-check
/**
 * xi-play —— 她自己的时间（等价搬自旧栈 `src/play/` 的第一层）
 *
 * 这一批只搬「续玩进度」与「开机提示」这两块**纯状态**（旧栈 5 个文件里的 session.ts / startup.ts）：
 *   - `xiPlay`：玩到哪了 / 记一轮 / 收工 / 渲染成一句 → 重启后能接上
 *   - `xiStartup`：醒过来要说的那三件事，取一次就清空
 *
 * **不给工具**：old 这一层本来就没有工具（`play_history` 属于下一批，要连 game-journal）。
 * 也不主动问她「该不该玩」——她要不要玩是她的事（初衷第零章）。
 */
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { queryPlayHistory } from './lib/history.js';
import { createGameJournal, buildDid, guessGameByWords, gameLabel } from './lib/journal.js';
import { createPhoneJournal } from './lib/phone-journal.js';
import { createPlaySession } from './lib/session.js';
import { buildStartupNotice, createStartupNotice } from './lib/startup.js';
import { buildWrapUpPrompt } from './lib/wrapup.js';

export const name = 'xi-play';

export const Config = z.object({
  enabled: z.boolean().default(true).description('续玩进度与开机提示总开关'),
  sessionFile: z
    .string()
    .default(process.env.PLAY_SESSION_FILE || 'data/play-session.json')
    .description('续玩进度落盘（相对仓库根；旧的 data/play-session.json 同名同结构）'),
  journalDir: z
    .string()
    .default(process.env.PLAY_JOURNAL_DIR || 'data/play')
    .description('游戏流水目录（相对仓库根）：一天一个 game-YYYYMMDD.jsonl，永久留着'),
  journalKeepDays: z
    .number()
    .default(Number(process.env.PLAY_JOURNAL_KEEP_DAYS ?? 0))
    .description('流水保留几天；0 = 永久不清理（旧栈默认永久）'),
  phoneJournalDir: z
    .string()
    .default(process.env.PLAY_PHONE_JOURNAL_DIR || 'data/phone')
    .description('手机域「自己玩的流水」目录（相对仓库根）；play_history 会把两边并起来'),
});

export const inject = ['xiCore', 'tools'];

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-play] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-play] ${t}`),
    error: (/** @type {string} */ t) => ctx.logger?.error?.(`[xi-play] ${t}`),
  };

  const cfg = {
    enabled: true,
    sessionFile: 'data/play-session.json',
    journalDir: 'data/play',
    journalKeepDays: 0,
    phoneJournalDir: 'data/phone',
    ...(config ?? {}),
  };
  if (cfg.enabled === false) {
    log.info('续玩进度没开——不提供 xiPlay / xiStartup');
    return;
  }

  const repoRoot = String(core?.paths?.repoRoot ?? process.cwd());
  const abs = (/** @type {string} */ p) => (path.isAbsolute(p) ? p : path.join(repoRoot, p));
  const file = abs(String(cfg.sessionFile));

  const session = createPlaySession({ file, logger: log });
  const journal = createGameJournal({
    dir: abs(String(cfg.journalDir)),
    keepDays: Math.max(0, Number(cfg.journalKeepDays) || 0),
    logger: log,
  });
  const phoneJournal = createPhoneJournal({ dir: abs(String(cfg.phoneJournalDir)) });

  // 有意义的事写进经历层。返回 false = 下游还没起来，session 会先把事件攒着，等接上再补。
  session.setEventSink((event) => {
    const memory = ctx.get?.('xiMemory', false);
    if (!memory?.noteExperience) return false;
    memory.noteExperience({ kind: 'play', title: event, source: 'play' });
    return true;
  });

  void session.load();

  /**
   * 收工：先收进度，再把这一段压成一条流水（旧栈 C1 同款）。
   *
   * 流水写失败只留 warn，不挡收工——她收工是她的事，记不住账不是她的错。
   */
  function finishPlay(next) {
    const before = session.get();
    const done = session.finish(next);
    if (!done || !before) return done;

    try {
      const said = [before.what, ...(before.events ?? []), before.lastStep].filter(Boolean).join(' ');
      void journal.append({
        game: guessGameByWords(said),
        at: Date.now(),
        // 「玩了几分钟」现在拿不到：续玩进度没记开始时间（已知缺口，等 session 记 startedAt）
        minutes: 0,
        rounds: Number(before.round) || 0,
        did: buildDid(before.events ?? [], before.lastStep),
        ...(done.next ? { next: done.next } : {}),
        ...(before.goal ? { intent: before.goal } : {}),
      });
    } catch (error) {
      log.warn(`收工时写游戏流水失败：${String(error)}`);
    }
    return done;
  }

  try {
    ctx.provide?.('xiPlay', {
      load: () => session.load(),
      get: () => session.get(),
      noteRound: session.noteRound,
      finish: finishPlay,
      clear: session.clear,
      render: () => session.render(),
      flushEvents: () => session.flushEvents(),
      pendingCount: () => session.pendingCount(),
      readHistory: (opts) => journal.read(opts),
      readIndex: () => journal.readIndex(),
      /** 收工回顾那段提示词（口径照旧栈：不报轮数、不用系统措辞） */
      renderWrapUp: (input = {}) => {
        const cur = session.get();
        const said = [cur?.what, ...(cur?.events ?? [])].filter(Boolean).join(' ');
        return buildWrapUpPrompt({
          game: input.game ?? gameLabel(guessGameByWords(said)),
          minutes: Number(input.minutes ?? 0),
          rounds: Number(input.rounds ?? cur?.round ?? 0),
          recentEvents: input.recentEvents ?? cur?.events ?? [],
          ...(input.farewell ? { farewell: input.farewell } : {}),
          ...(input.memoryHint ? { memoryHint: input.memoryHint } : {}),
        });
      },
    });
  } catch (error) {
    log.warn(`provide('xiPlay') 失败：${String(error)}`);
  }

  /* ── 工具：翻自己玩过什么（游戏流水 + 手机流水合并） ───────────── */
  /** @type {Array<() => void>} */
  const disposers = [];
  try {
    disposers.push(
      ctx.tools.register({
        name: 'play_history',
        description:
          '翻自己玩过什么：玩游戏（我的世界 / 杀戮尖塔 / 星露谷）和自己玩手机，按天精确查，不靠印象。' +
          '他问「十天前你在玩什么」「上个月 15 号玩了啥」「你第一次玩我的世界是什么时候」时用它。' +
          '三种问法：days=最近几天；from/to=指定日期；first=true + game=要「第一次」那条。' +
          '想翻更早的聊天记忆用 memory_recall，不要用这个。',
        parameters: {
          type: 'object',
          properties: {
            scope: {
              type: 'string',
              enum: ['all', 'game', 'phone'],
              description: '查哪边：all=游戏+手机（默认）/ game=只查游戏 / phone=只查玩手机',
            },
            game: {
              type: 'string',
              maxLength: 40,
              description: '只查某个游戏：minecraft / spire / stardew（scope=phone 时忽略）',
            },
            days: { type: 'integer', minimum: 1, maximum: 400, description: '最近多少天（默认 10）' },
            from: { type: 'string', maxLength: 10, description: '起始日期 YYYY-MM-DD（含当天）' },
            to: { type: 'string', maxLength: 10, description: '结束日期 YYYY-MM-DD（含当天）' },
            first: { type: 'boolean', description: '要「第一次玩」那一条（必须配 game；只能查游戏）' },
            limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多几条（默认 20）' },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'string' },
          render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
        },
        timeoutMs: 30_000,
        async execute(/** @type {any} */ args) {
          try {
            return await queryPlayHistory(args ?? {}, {
              readGames: (opts) => journal.read(opts),
              readPhone: (opts) => phoneJournal.read(opts),
            });
          } catch (error) {
            log.warn(`play_history 查失败：${String(error)}`);
            return '翻流水的时候出错了，可能是文件读不了。过会儿再试试。';
          }
        },
      }),
    );
  } catch (error) {
    log.warn(`play_history 注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  const startup = createStartupNotice();
  try {
    ctx.provide?.('xiStartup', {
      setStartupNotice: (text) => startup.set(text),
      takeStartupNotice: () => startup.take(),
      peekStartupNotice: () => startup.peek(),
      buildStartupNotice,
    });
  } catch (error) {
    log.warn(`provide('xiStartup') 失败：${String(error)}`);
  }

  log.info(`续玩进度已就绪：${file}`);
}