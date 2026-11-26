// @ts-check
/**
 * xi-context —— 把「她本来就知道的事」作为**运行时上下文**注入。
 *
 * 为什么不用 systemPrompt.section：
 *   人格段用 `complete: true`（整段覆盖），普通 section 会被顶掉；而且 section 是静态文本。
 *   `systemPrompt.context({ text })` 的 `text` 支持函数、每轮重新求值，且会以「带来源的
 *   user 快照」进历史 —— 正好是「她想起来了」而不是「system 里塞了一段资料」。
 *
 * 数据来自 `ctx.xiMemory.cachedNarrative()`（同步读缓存，避免在组装路径里等 Mongo）。
 */
import { isMineAgent } from '../xi-shared/mine.js';

/** 这些段只属于汐自己：子智能体（standard preset）拿到的是空串，段会被组装丢掉。 */
const minePromptContext = (ctx, options) => ctx.systemPrompt.context({
  ...options,
  text: (context) => {
    if (!isMineAgent(context)) return '';
    return typeof options.text === 'function' ? options.text(context) : options.text;
  },
});
import z from '@deepseek-ai/schemastery';
import { isOwnerPrivateSession } from './lib/scope.js';
import { formatNow } from './lib/time.js';

export const name = 'xi-context';

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  order: z.number().default(500).description('上下文排序（越小越靠前）'),
  required: z.boolean().default(false).description('空缓存时也保留这一段'),
});

export const inject = ['systemPrompt', 'xiMemory'];

const DEFAULTS = {
  /** 上下文排序（同一轮内按 order 升序拼） */
  order: 500,
  /** 是否标记为必需（抑制运行时上下文时也保留）。默认 false：空缓存时允许被略过 */
  required: false,
};

/**
 * 会话「还算新」的判定：surface 节点数少于这个值，就多带最近几句原话。
 *
 * 第一轮大约是 6~7 个节点（system + 本轮输入 + agent-instructions + 记忆快照 +
 * 技能清单 + 时间戳），所以 12 差不多是「前两轮」——切主那晚新会话正好被罩住。
 */
const FRESH_SESSION_NODES = 12;

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const core = ctx.get?.('xiCore', false);
  const ownerQq = Number(core?.ownerQq ?? 0) || 0;
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-context] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-context] ${t}`),
  };

  /*
   * 「现在」：今天几号、星期几、几点、早上还是深夜。
   * 不注入这个，她所有「该睡了」「下班了没」都是瞎猜——时间感是人格的一部分，不是装饰。
   */
  let disposeNow = null;
  try {
    disposeNow = minePromptContext(ctx, {
      name: 'xi:now',
      order: Math.max(0, cfg.order - 300),
      required: false,
      text: () => {
        try {
          return formatNow(core?.now?.() ?? new Date());
        } catch {
          return '';
        }
      },
    });
    log.info('时间上下文已注册');
  } catch (error) {
    log.warn(`时间上下文注册失败：${String(error)}`);
  }

  let dispose = null;
  try {
    dispose = minePromptContext(ctx, {
      name: 'xi:memory',
      order: cfg.order,
      required: cfg.required === true,
      // 同步返回缓存；空字符串时宿主会当"没有这一段"，不会污染提示词。
      // 场景从 agent 的 sessionId 推：群里只给这个群的缓存，绝不回落到私聊缓存。
      text: (context) => {
        try {
          const session = context?.agent?.session;
          const sessionId = session?.id ?? '';
          const scope = ctx.xiMemory?.scopeOfSession?.(sessionId) ?? 'private';
          /*
           * 会话历史还短的时候（刚开一段 / 刚切主）多带最近几句原话，帮她把话接上；
           * 历史长起来了就别带了——那几句历史里本来就有，再抄一遍等于每轮钉一条重复快照。
           * surface.nodes 里装着 system、本轮输入和几条注入，第一轮就有六七条，
           * 所以阈值按「约前两轮」来定，不是按消息条数。
           */
          const nodeCount = Number(session?.surface?.nodes?.length ?? Number.MAX_SAFE_INTEGER);
          const withRecent = nodeCount < FRESH_SESSION_NODES;
          // 群里只给这个群的缓存；别人的 private:<qq> 不注入橘子的私聊记忆
          if (ctx.xiMemory?.isGroupScope?.(scope)) {
            return ctx.xiMemory?.cachedNarrative?.(scope, { withRecent }) ?? '';
          }
          if (!isOwnerPrivateSession(sessionId, ownerQq)) return '';
          return ctx.xiMemory?.cachedNarrative?.('private', { withRecent }) ?? '';
        } catch (error) {
          log.warn(`读记忆缓存失败：${String(error)}`);
          return '';
        }
      },
    });
    log.info(`记忆上下文已注册 order=${cfg.order} required=${cfg.required}`);
  } catch (error) {
    log.warn(`记忆上下文注册失败：${String(error)}`);
  }

  /*
   * 她惦记的事（xi-todo）：只在有 open 条目时出现，空清单返回空串（不占提示词）。
   * 照旧栈 due.ts 的口径：**只注入、不推送**——到点只是「出现在上下文里」，提不提她自己定。
   */
  let disposeTodo = null;
  try {
    disposeTodo = minePromptContext(ctx, {
      name: 'xi:todo',
      order: cfg.order + 1,
      required: false,
      text: (context) => {
        try {
          // 「她惦记的事」是私事：群里不注入（旧栈 due 只在私聊出现）
          const scope = ctx.xiMemory?.scopeOfSession?.(context?.agent?.session?.id ?? '') ?? 'private';
          if (ctx.xiMemory?.isGroupScope?.(scope)) return '';
          if (!isOwnerPrivateSession(context?.agent?.session?.id ?? '', ownerQq)) return '';
          return ctx.get?.('xiTodo', false)?.renderHint?.() ?? '';
        } catch {
          return '';
        }
      },
    });
    log.info('待办上下文已注册');
  } catch (error) {
    log.warn(`待办上下文注册失败：${String(error)}`);
  }

  /*
   * 她的喜好（xi-preferences）：空档案返回空串，不占提示词。
   * 照旧栈：只是「她自己攒下来的印象」，不是推荐任务。
   */
  let disposePreferences = null;
  try {
    disposePreferences = minePromptContext(ctx, {
      name: 'xi:preferences',
      order: cfg.order + 2,
      required: false,
      text: (context) => {
        try {
          // 喜好档案里可能有「他怎么称呼我」这类私事：群里不注入
          const scope = ctx.xiMemory?.scopeOfSession?.(context?.agent?.session?.id ?? '') ?? 'private';
          if (ctx.xiMemory?.isGroupScope?.(scope)) return '';
          if (!isOwnerPrivateSession(context?.agent?.session?.id ?? '', ownerQq)) return '';
          return ctx.get?.('xiPreferences', false)?.renderHint?.() ?? '';
        } catch {
          return '';
        }
      },
    });
    log.info('喜好上下文已注册');
  } catch (error) {
    log.warn(`喜好上下文注册失败：${String(error)}`);
  }

  /*
   * 她自己的表情包库（xi-stickers）：这一轮能点哪些情绪词。
   * 旧栈是每轮现算一张「情绪词｜几张」清单当动态提示（`chat.ts` 330-372，不进历史）；
   * 这里同样只当运行时上下文，空库返回空串（没得挑就别教她写标记）。
   */
  let disposeStickers = null;
  try {
    disposeStickers = minePromptContext(ctx, {
      name: 'xi:stickers',
      order: cfg.order + 2,
      required: false,
      text: (context) => {
        try {
          const sessionId = context?.agent?.session?.id ?? '';
          const scope = ctx.xiMemory?.scopeOfSession?.(sessionId) ?? 'private';
          if (ctx.xiMemory?.isGroupScope?.(scope)) return '';
          if (!isOwnerPrivateSession(sessionId, ownerQq)) return '';
          /*
           * 只给 **QQ 那条会话**清单（20261107 橘子问「你为什么不发表情呀」之后补）。
           * 为什么：发图只有 QQ 私聊有出口（`xi-dialog` → `sendPrivateMsg` image 段）；
           * dsh 界面的会话**宿主不让助手侧输出图片**（待办 D9：适配器只输出文本），
           * 给了清单她也只能点空——她真在界面里点了两次，一个都没出来。
           */
          if (sessionId === 'xi-main' || sessionId.startsWith('xi-main:') || sessionId.startsWith('xi-main-')) return '';
          if (sessionId.startsWith('session-')) return '';
          return ctx.get?.('xiStickers', false)?.renderHint?.() ?? '';
        } catch {
          return '';
        }
      },
    });
    log.info('表情包清单上下文已注册');
  } catch (error) {
    log.warn(`表情包清单上下文注册失败：${String(error)}`);
  }

  /*
   * 她手机上的状态（xi-phone，B8）：他派的活 / 玩到哪了 / 最近点开看过什么。
   * 只在私聊注入（手机是她和橘子之间的事），空时返回空串。
   */
  let disposePhone = null;
  try {
    disposePhone = minePromptContext(ctx, {
      name: 'xi:phone-state',  // 和 xi-phone 自己的 xi:phone 分开：同名会让后注册的那个失败（20261103 实测）
      order: cfg.order + 3,
      required: false,
      text: (context) => {
        try {
          const scope = ctx.xiMemory?.scopeOfSession?.(context?.agent?.session?.id ?? '') ?? 'private';
          if (ctx.xiMemory?.isGroupScope?.(scope)) return '';
          if (!isOwnerPrivateSession(context?.agent?.session?.id ?? '', ownerQq)) return '';
          return ctx.get?.('xiPhone', false)?.renderHint?.() ?? '';
        } catch {
          return '';
        }
      },
    });
    log.info('手机上下文已注册');
  } catch (error) {
    log.warn(`手机上下文注册失败：${String(error)}`);
  }

  /*
   * 她在追的剧（xi-video）：只放「最近在追的一两部」，一部一句话。
   * 群里不注入（这是她自己的事），没有内容返回空串。
   */
  let disposeVideo = null;
  try {
    disposeVideo = minePromptContext(ctx, {
      name: 'xi:video',
      order: cfg.order + 4,
      required: false,
      text: (context) => {
        try {
          const scope = ctx.xiMemory?.scopeOfSession?.(context?.agent?.session?.id ?? '') ?? 'private';
          if (ctx.xiMemory?.isGroupScope?.(scope)) return '';
          if (!isOwnerPrivateSession(context?.agent?.session?.id ?? '', ownerQq)) return '';
          // 把会话 id 带过去：视频结果只回给「交这条视频的那条会话」
          return ctx.get?.('xiVideo', false)?.renderHint?.(context?.agent?.session?.id ?? '') ?? '';
        } catch {
          return '';
        }
      },
    });
    log.info('视频上下文已注册');
  } catch (error) {
    log.warn(`视频上下文注册失败：${String(error)}`);
  }

  /*
   * 她刚从自己的时间回来（xi-own-time）：最近 8 小时内有独处段，就给她一段
   * **系统时间线摘要**，让她回到私聊也知道刚才在干嘛。群里 / 独处中不注入。
   */
  let disposeSelfRecent = null;
  try {
    disposeSelfRecent = minePromptContext(ctx, {
      name: 'xi:self-recent',
      order: cfg.order + 3.5,
      required: false,
      text: (context) => {
        try {
          const sessionId = context?.agent?.session?.id ?? '';
          const scope = ctx.xiMemory?.scopeOfSession?.(sessionId) ?? 'private';
          // 只给她自己的私聊 / UI；别人的 private:<qq> 不能看到她独处的时间线
          if (scope !== 'private' || !isOwnerPrivateSession(sessionId, Number(core?.ownerQq ?? 0))) return '';
          const brief = ctx.get?.('xiOwnTime', false)?.selfBrief?.();
          if (!brief?.text || !brief?.at) return '';
          // 24 小时：睡一夜起来还带得到昨晚那段（原来是 8 小时，隔天就忘）
          if (Date.now() - Number(brief.at) > 24 * 3_600_000) return '';
          return `【我刚从自己的时间回来】\n${String(brief.text).trim()}\n这是系统记的我刚才做了什么；想细说再提，不必逐条报备。`;
        } catch {
          return '';
        }
      },
    });
    log.info('独处回顾上下文已注册');
  } catch (error) {
    log.warn(`独处回顾上下文注册失败：${String(error)}`);
  }

  /*
   * 她会做的事（xi-skills）：只给清单（名字 + 会用几次），不展开步骤——
   * 要看步骤她自己 skill_recall。群里不注入（这是她自己的手账）。
   */
  let disposeSkills = null;
  try {
    disposeSkills = minePromptContext(ctx, {
      name: 'xi:skills',
      order: cfg.order + 5,
      required: false,
      text: (context) => {
        try {
          const scope = ctx.xiMemory?.scopeOfSession?.(context?.agent?.session?.id ?? '') ?? 'private';
          if (ctx.xiMemory?.isGroupScope?.(scope)) return '';
          if (!isOwnerPrivateSession(context?.agent?.session?.id ?? '', ownerQq)) return '';
          return ctx.get?.('xiSkills', false)?.renderRoster?.() ?? '';
        } catch {
          return '';
        }
      },
    });
    log.info('技能清单上下文已注册');
  } catch (error) {
    log.warn(`技能清单上下文注册失败：${String(error)}`);
  }

  /*
   * 画图结果（xi-image）：画好 / 没画成，取走即清。
   * **不是通知**：只把「你那张有结果了、原因是这个」告诉她，说不说由她定——
   * 旧栈是系统直接发一句「没画成：xxx」，那是机器在说话。群里不注入（画图是她和他的事）。
   */
  let disposeImage = null;
  try {
    disposeImage = minePromptContext(ctx, {
      name: 'xi:image',
      order: cfg.order + 6,
      required: false,
      text: (context) => {
        try {
          const scope = ctx.xiMemory?.scopeOfSession?.(context?.agent?.session?.id ?? '') ?? 'private';
          if (ctx.xiMemory?.isGroupScope?.(scope)) return '';
          if (!isOwnerPrivateSession(context?.agent?.session?.id ?? '', ownerQq)) return '';
          // 画图结果也只回给「下那张图的那条会话」（20261110，和视频同一个坑）
          return ctx.get?.('xiImage', false)?.renderHint?.(context?.agent?.session?.id ?? '') ?? '';
        } catch {
          return '';
        }
      },
    });
    log.info('画图上下文已注册');
  } catch (error) {
    log.warn(`画图上下文注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof dispose === 'function') dispose();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeTodo === 'function') disposeTodo();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposePreferences === 'function') disposePreferences();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposePhone === 'function') disposePhone();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeSelfRecent === 'function') disposeSelfRecent();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeVideo === 'function') disposeVideo();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeSkills === 'function') disposeSkills();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeImage === 'function') disposeImage();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof disposeNow === 'function') disposeNow();
    } catch {
      /* 忽略 */
    }
  });
}
