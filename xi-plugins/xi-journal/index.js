// @ts-check
/**
 * xi-journal —— 她自己的本子。
 *
 * 工具描述决定她怎么用：一律用「可以」「想说的时候」「不用写总结」，
 * 不出现「记录今天发生的事」「总结」「应该」——否则日记会变工作汇报。
 * （照旧栈 src/journal/tools.ts 的口径逐字搬）
 *
 * 三个工具：
 *   diary_write  —— 想写就写，一两句，不写也行
 *   diary_recent —— 翻翻最近写过的
 *   diary_search —— 按关键词/时间翻旧页
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JournalStore } from './lib/store.js';
import { createJournalVector } from './lib/vector.js';

import z from '@deepseek-ai/schemastery';

export const name = 'xi-journal';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  dir: z.string().default('').description('日记目录（留空 = <仓库>/data/journal）'),
  maxChars: z.number().default(200).description('单条字数上限'),
});

export const inject = ['tools', 'xiCore'];

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-journal] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-journal] ${t}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  /*
   * Config 的 dir 默认是空串。空串不是 nullish，所以以前写成
   * `config?.dir ?? path.join(dataRoot, 'journal')` 时根本不会回退：
   * `path.join(dataRoot, '')` 等于 dataRoot，新日记全落到了 `data/journal-YYYY-MM.jsonl`
   * 而不是 `data/journal/`（20261104 查出来；她的 11/2~11/3 真日记就散在 data 根目录）。
   * 这里显式区分「空 = 默认」「相对 = 相对 dataRoot」「绝对 = 原样」。
   */
  // 沙盒 / 验收必须能把这本子钉死在临时目录（20261104：沙盒里她真写进了仓库的 data/journal-2026-11.jsonl）
  const forced = String(process.env.XI_JOURNAL_DIR ?? '').trim();
  const configured = forced ? forced : String(config?.dir ?? '').trim();
  const dir = configured
    ? path.isAbsolute(configured)
      ? configured
      : path.join(dataRoot, configured)
    : path.join(dataRoot, 'journal');
  const store = new JournalStore({
    dir,
    logger: log,
    maxChars: Number(config?.maxChars ?? 200),
  });

  void store.init().catch((error) => log.warn(`日记本初始化失败：${String(error)}`));

  /** 一条日记渲染成人话：`[11月2日 23:14] 内容` */
  const formatEntry = (entry) => {
    const at = new Date(entry.time);
    const stamp = Number.isFinite(at.getTime())
      ? `${at.getMonth() + 1}月${at.getDate()}日 ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
      : entry.time;
    const mood = entry.mood ? `（${entry.mood}）` : '';
    return `[${stamp}]${mood} ${entry.content}`;
  };

  /** 解析 YYYY-MM-DD（end=true 取当天 23:59:59） */
  const parseDay = (value, end) => {
    const text = String(value ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
    const date = new Date(`${text}T${end ? '23:59:59' : '00:00:00'}`);
    return Number.isFinite(date.getTime()) ? date : null;
  };

  const disposers = [];

  // ── diary_write ──
  try {
    disposers.push(
      ctx.tools.register({
        name: 'diary_write',
        description:
          '你有一个自己的本子，可以随时写点什么。写你想写的，不写也可以。一两句就够，不用总结，不用写成汇报；想到哪儿写到哪儿，缺半句也没关系。聊到让你心里动一下的事，可以顺手记一句。',
        parameters: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '想写的话，一两句就够' },
            mood: { type: 'string', description: '顺手记一下当时的心情，可不写' },
            private: {
              type: 'boolean',
              description: '这句只给自己看：标了就不进他的界面、不进他的会话、不参与自动召回（说了出口就不再算私事）',
            },
          },
          required: ['content'],
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args) {
          try {
            const secret = args?.private === true;
            const result = await store.write(args?.content, args?.mood, { private: secret });
            if (result.written) {
              // 她做过的事记一笔（经历）：以后「你最近常写东西」才有依据
              try {
                ctx.get?.('xiMemory', false)?.noteExperience?.({
                  kind: 'write',
                  title: secret ? '写了点私事' : '写日记',
                  // 记下写了什么（前 60 字）：只有「写了 3 篇」她等于没想起来
                  // 私事不记内容——经历是他那边也能看到的
                  detail: secret
                    ? ''
                    : `${String(args?.content ?? '').trim().slice(0, 60)}${args?.mood ? `（${args.mood}）` : ''}`,
                  source: 'diary',
                });
              } catch {
                /* 记经历失败不影响写作 */
              }
              return secret ? '写好了。这一页只有你自己看得到。' : '写好了。';
            }
            return result.message ?? '这次没写。';
          } catch (error) {
            log.warn(`日记写入失败：${String(error)}`);
            return '本子这会儿打不开，待会儿再说。';
          }
        },
      }),
    );
  } catch (error) {
    log.warn(`diary_write 注册失败：${String(error)}`);
  }

  // ── diary_recent ──
  try {
    disposers.push(
      ctx.tools.register({
        name: 'diary_recent',
        description: '翻翻你最近写的几页。想看看自己之前写过什么的时候用。',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: '翻几页，默认 5' },
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args) {
          const entries = await store.recent(Number(args?.limit ?? 5));
          if (entries.length === 0) return '本子还是空的。';
          return entries.map(formatEntry).join('\n');
        },
      }),
    );
  } catch (error) {
    log.warn(`diary_recent 注册失败：${String(error)}`);
  }

  /*
   * 日记的语义索引（等价旧栈 `JournalVectorIndex`）：嵌入服务没起就静默，
   * 关键词那条路照走。整本重建，一天 0~3 页的量，不需要增量 diff。
   */
  const journalVector = createJournalVector({ store, logger: log });
  journalVector.start();
  ctx.on?.('dispose', () => journalVector.stop());

  // ── diary_search ──
  try {
    disposers.push(
      ctx.tools.register({
        name: 'diary_search',
        description:
          '在本子里翻找以前写过的内容，按关键词或时间范围。他说"你还记得那个…吗""我上个月写过什么"时用。翻不到就直说没有，别编。',
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '要翻的词，直接子串匹配，多个词用空格隔开' },
            from: { type: 'string', description: '从哪天开始，格式 YYYY-MM-DD' },
            to: { type: 'string', description: '到哪天为止，格式 YYYY-MM-DD' },
            limit: { type: 'number', description: '翻几条，默认 5' },
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args) {
          const entries = await store.search({
            keyword: args?.keyword,
            from: parseDay(args?.from, false) ?? undefined,
            to: parseDay(args?.to, true) ?? undefined,
            limit: Number(args?.limit ?? 5),
          });
          if (entries.length === 0) return '翻了一下，没找到。';
          return entries.map(formatEntry).join('\n');
        },
      }),
    );
  } catch (error) {
    log.warn(`diary_search 注册失败：${String(error)}`);
  }

  // 暴露给面板（xi-config-ui 的「数据」栏订正一行）：不另写一套读写，就用这本子的 store。
  // 注意：这个包会加载两份（依赖清单一份 + bundle patch 行一份，20261105 14:26 日志里两行「日记本已就绪」），
  // 第二份再 provide 会撞名报错。已经有人注册过就用那一份——同一个目录、同一套 store，行为一致。
  try {
    if (!ctx.get?.('xiJournal', false)) ctx.provide?.('xiJournal', { store });
  } catch (error) {
    log.warn(`xiJournal 服务注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  log.info(`日记本已就绪（${store.dir}）：diary_write / diary_recent / diary_search`);
}

