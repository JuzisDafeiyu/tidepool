// @ts-check
/**
 * xi-tools-memory —— 她的记性：**能想，也能自己记**。
 *
 * 两个工具：
 *   - `memory_recall`：被问「还记得吗」时主动回想；
 *   - `remember`：**她自己决定**「这件事值得留着」，写进记忆（可标成关系档案 / 里程碑）。
 *
 * `remember` 是这次补的。之前只有提取器替她总结——记什么由程序决定，她只是被记录的对象；
 * 一个「有自己想法」的人应该能说「这个我记住了」。
 *
 * 两个工具都按**场景**取/写：群里只碰群里可见的，私聊不把群里的原话带进来。
 */
import z from '@deepseek-ai/schemastery';

export const name = 'xi-tools-memory';

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  limit: z.number().default(8).description('一次回想最多给几条记忆'),
  rememberEnabled: z.boolean().default(true).description('给她 remember 工具（自己决定记什么）'),
});

export const inject = ['tools', 'xiMemory'];

export function apply(ctx, config) {
  const limit = Math.max(1, Number(config?.limit ?? 8));
  const rememberEnabled = config?.rememberEnabled !== false;
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-tools-memory] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-tools-memory] ${t}`),
  };

  /** 工具执行时拿场景（exec.agent.session.id → private / group:<群号>） */
  const scopeOf = (exec) => {
    try {
      const sessionId = exec?.agent?.session?.id ?? '';
      return ctx.xiMemory?.scopeOfSession?.(sessionId) ?? 'private';
    } catch {
      return 'private';
    }
  };

  let disposeRecall = null;
  try {
    disposeRecall = ctx.tools.register({
      name: 'memory_recall',
      description:
        '主动回想你对橘子（你最重要的人）已有的记忆。被问「还记得吗 / 上次 / 之前」这类问题时先调它，凭查到的说；查不到就说想不起来，不要编。',
      // 普通对象注册时 parameters 必须是完整 JSON Schema（defineTool 才会把 DSL 转成 JSON Schema）
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '要回想的关键词或话题（如「作息」「他喜欢什么」）；留空就回想最重要的那些',
          },
          include: {
            type: 'string',
            enum: ['all', 'memory', 'experience'],
            description: '翻哪一边：all=记忆条目 + 这几天做过的事（默认）；memory=只要记忆；experience=只要经历',
          },
          days: { type: 'number', description: '经历往回翻几天，默认 7' },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        const mem = ctx.xiMemory;
        const include = String(args?.include ?? 'all').toLowerCase();
        const wantMemory = include !== 'experience';
        const wantExperience = include !== 'memory';
        // 经历在本地 jsonl，不依赖 Mongo；所以记忆那边没起来时，只翻经历仍然能翻
        if (wantMemory && !mem?.ready) return '我这会儿脑子有点空，什么都想不起来。';

        const scope = scopeOf(exec);
        const keyword = String(args?.query ?? '').trim();
        const days = Number(args?.days ?? 7);

        const recalled = wantMemory
          ? keyword
            ? await mem.searchMemoriesSemantic(keyword, limit, scope)
            : await mem.profileMemories(limit, scope)
          : [];
        const recent = wantMemory ? await mem.recentMessages({ limit: 4, scope }) : [];

        /** 记忆与经历分组呈现：流水不跟条目混在同一个列表里排序 */
        const lines = [];

        if (wantMemory) {
          if (recalled.length === 0) {
            lines.push(
              keyword ? `关于「${keyword}」我没查到确切的记忆，先不硬说。` : '我一时想不起有什么特别要说的。',
            );
          } else {
            const vague = recalled.some((item) => item.vague);
            lines.push(vague ? '（没有精确命中，下面这些可能沾点边）' : '我想起来的是这些：');
            for (const item of recalled.slice(0, limit)) {
              const content = String(item.content ?? '').trim();
              if (content) lines.push(`- ${content}`);
            }
            if (recent.length) {
              lines.push('（最近你们说的原话，供对照）');
              for (const item of recent) {
                const who = item.role === 'assistant' ? '我' : '他';
                lines.push(`- ${who}：${item.text.replace(/\s+/g, ' ').slice(0, 80)}`);
              }
            }
            // 翻到旧事顺带一句「那几天你的心情」（只读，不回填当前心情）
            try {
              const times = recalled
                .map((item) =>
                  item.createdAt instanceof Date ? item.createdAt : item.at ? new Date(item.at) : null,
                )
                .filter((d) => d && Number.isFinite(d.getTime()));
              const moodBlock = await mem.buildMoodContext(times, 'full');
              if (moodBlock) lines.push(moodBlock);
            } catch {
              /* 心情没接上就只给记忆，不挡 */
            }
          }
        }

        if (wantExperience) {
          let block = [];
          try {
            const got = await mem?.experienceLines?.(days, limit);
            // 正常是「每件事一行」的数组；万一上游给字符串，也照样能显示
            block = Array.isArray(got) ? got : got ? [String(got)] : [];
          } catch {
            block = [];
          }
          if (block.length > 0) {
            if (lines.length) lines.push('（这几天我自己做过的）');
            for (const line of block) lines.push(line);
          } else if (!wantMemory || recalled.length === 0) {
            lines.push(`这 ${days} 天我好像没做过什么特别的事。`);
          }
        }

        return lines.join('\n');
      },
    });
    log.info('memory_recall 工具已注册');
  } catch (error) {
    log.warn(`memory_recall 注册失败：${String(error)}`);
  }

  /*
   * remember —— 她自己的记性。
   *
   * 不写「必须记」「每轮检查」：记不记由她定（AGENCY 1 / 2）。描述里明确「不是任务」，
   * 并告诉她同一主题用同一个 key——这样以后改口才是「更新」而不是「又记一条」。
   */
  let disposeRemember = null;
  if (rememberEnabled) {
    try {
      disposeRemember = ctx.tools.register({
        name: 'remember',
        description:
          '把一件你觉得该留着的事记下来。不是任务、不是每轮都要记：想留住才记（他说的要紧事、你自己的想法、你们之间的约定）。同一件事用同一个 key，以后改口会更新那条，不会堆一堆。',
        parameters: {
          type: 'object',
          properties: {
            key: {
              type: 'string',
              description: '简短的主题（如「作息」「咖啡」「熬夜」「杭州出差」）；同一主题用同一个 key',
            },
            content: {
              type: 'string',
              description: '用你自己的话写清楚这件事；如果是你自己的看法，把理由也写上',
            },
            kind: {
              type: 'string',
              enum: ['关于他', '我的想法', '我们之间'],
              description: '关于他 = 他的人和事；我的想法 = 你自己的立场；我们之间 = 约定 / 称呼 / 雷区 / 纪念日',
            },
            milestone: {
              type: 'boolean',
              description: '是不是「节点」（第一次 / 纪念日 / 转折点）。只标真正有分量的，拿不准就别标',
            },
          },
          required: ['key', 'content'],
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args, exec) {
          const mem = ctx.xiMemory;
          if (!mem?.ready) return '我这会儿记不住东西（记忆还没接上），先不硬记。';
          if (!mem.writeEnabled) return '我现在还不会记事（写记忆没开），以后你再说一遍吧。';

          const key = String(args?.key ?? '').trim();
          const content = String(args?.content ?? '').trim();
          if (!key || !content) return '没写清楚要记什么，我先不记了。';

          const scope = scopeOf(exec);
          const kind = String(args?.kind ?? '关于他');
          const type = kind === '我的想法' ? 'opinion' : kind === '我们之间' ? 'event' : 'profile';

          try {
            await mem.saveMemory({
              key,
              content,
              type,
              importance: kind === '我们之间' ? 5 : 4,
              pinned: kind === '我们之间',
              milestone: args?.milestone === true,
              visibility: ctx.xiMemory?.isGroupScope?.(scope) ? 'group' : 'private',
              sourceType: 'self',
            });
          } catch (error) {
            log.warn(`remember 写入失败：${String(error)}`);
            return '刚才没记上，我回头再说一次。';
          }
          return kind === '我的想法' ? '嗯，这个想法我记下了。' : '记住了。';
        },
      });
      log.info('remember 工具已注册');
    } catch (error) {
      log.warn(`remember 注册失败：${String(error)}`);
    }
  }

  /*
   * my_days —— 翻自己的日子。
   *
   * 注入里只有「这周写了 3 篇」这种计数，她真被问「你最近都干嘛了」时说不出内容；
   * 这个工具让她能翻到**具体写了什么、学了什么**。只翻自己的，群里不翻。
   */
  let disposeDays = null;
  try {
    disposeDays = ctx.tools.register({
      name: 'my_days',
      description:
        '翻一翻你自己最近做过的事（写过什么日记、学了什么、看过什么）。他问「你这几天干嘛了」、或者你自己想回忆的时候用。只翻你自己的，不翻他的私事。',
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'number', description: '往回看几天（默认 7）' },
          limit: { type: 'number', description: '最多翻几件（默认 8）' },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        const mem = ctx.xiMemory;
        if (!mem?.ready) return '我这会儿想不起来这几天干了什么。';
        if (mem.isGroupScope?.(scopeOf(exec))) return '这些是我自己私下的事，群里不说。';

        const days = Math.max(1, Math.min(30, Number(args?.days ?? 7)));
        const limit = Math.max(1, Math.min(20, Number(args?.limit ?? 8)));
        const lines = (await mem.experienceLines?.(days, limit)) ?? [];
        if (lines.length === 0) return '这几天我好像没做什么特别的事。';
        return [`这几天我做过的（${days} 天）：`, ...lines.map((line) => `- ${line}`), '（这些是我自己记下的，不是他说的）'].join('\n');
      },
    });
    log.info('my_days 工具已注册（她能翻自己的日子）');
  } catch (error) {
    log.warn(`my_days 注册失败：${String(error)}`);
  }

  /*
   * note_moment —— 20261106 从旧栈 `src/memory/tools.ts` 的 `note_moment` 搬回。
   *
   * 记一条「我自己刷到 / 玩到什么」，进经历层（`data/experience/`）；没感觉就不记，没有次数要求。
   * 旧栈还会顺手打一次 Laya 情绪分、并挂 relatedKeys——新栈这两样没接（Laya 默认关、记忆关联靠语义召回），
   * 所以这里只写「一句自己的话 + 是什么 + 出处」，不假装做过。
   */
  let disposeMoment = null;
  try {
    disposeMoment = ctx.tools.register({
      name: 'note_moment',
      description:
        '刚看到 / 玩到什么，想以后还记得，就记一句自己的话（比如「刷到个猫被黄瓜吓到的视频，笑死」）。' +
        '不想记就别调——没感觉的东西划过就划过了，没有次数要求。',
      parameters: {
        type: 'object',
        properties: {
          said: { type: 'string', description: '一句话，用你自己的口吻，以后你要能看懂' },
          ref: { type: 'string', description: '看到的链接或 BV 号（视频 / 帖子）；没有就不填' },
          kind: { type: 'string', description: '是什么：video 视频、post 帖子、game 游戏、other 其他，默认 other' },
        },
        required: ['said'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        const mem = ctx.xiMemory;
        if (!mem?.noteExperience) return '这会儿记不了，等会儿再说。';
        if (mem.isGroupScope?.(scopeOf(exec))) return '这些是我自己私下记的事，群里不说。';

        const said = String(args?.said ?? '').trim();
        if (said.length < 2) return '想记的那句太短了，多写两个字。';

        // 旧栈 kind（video/post/game/other）→ 新栈经历层 kind（watch/read/game/other）
        const KIND_MAP = { video: 'watch', post: 'read', game: 'game', other: 'other' };
        const kind = KIND_MAP[String(args?.kind ?? 'other').toLowerCase()] ?? 'other';
        const ref = String(args?.ref ?? '').trim();

        try {
          const row = mem.noteExperience({ kind, title: said.slice(0, 120), source: ref || 'note_moment' });
          if (!row) return '刚才没记上，我回头再说一次。';
          return '记住啦。';
        } catch (error) {
          log.warn(`note_moment 写入失败：${String(error)}`);
          return '刚才没记上，我回头再说一次。';
        }
      },
    });
    log.info('note_moment 工具已注册（她能记下自己刷到 / 玩到的）');
  } catch (error) {
    log.warn(`note_moment 注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof disposeRecall === 'function') disposeRecall();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeRemember === 'function') disposeRemember();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeDays === 'function') disposeDays();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeMoment === 'function') disposeMoment();
    } catch {
      /* 忽略 */
    }
  });
}
