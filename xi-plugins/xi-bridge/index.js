// @ts-check
/**
 * xi-bridge —— 两条会话之间的「近况桥」。
 *
 * 橘子 20261107 晚上定的：**QQ 一条、界面一条**（各自的写句柄，不再互相挡），
 * 但「要相连接，记忆不能断片」。
 *
 * 怎么接上：
 *   宿主把每条会话都存成 `.dsh/sessions/<工作区>/<会话id>/session.v4.jsonl.zstd`。
 *   这里只读（绝不写别人的会话），每轮把「另一条最近 8 条对话」摘要进来：
 *     【你们刚在另一头说过】（来自 QQ / 来自界面，时间戳）
 *   于是他在 QQ 说一句、回到界面接着聊，她看得见刚才那段；反过来也一样。
 *
 * 不做什么：
 *   - 不搬工具输出、不搬思考过程（只要「他说什么 / 她回什么」）；
 *   - 不修改对方会话（写入权只有它自己）；
 *   - 两条都没动静时不注入（不凭空添话）。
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
import { findPeerSession, findSessionById, readRecentTurns } from './lib/transcript.js';

export const name = 'xi-bridge';

/** 用了 systemPrompt 的提示段与 xiCore 的日志，按宿主规矩声明出来（否则拿不到服务） */
export const inject = ['xiCore', 'systemPrompt'];

export const Config = z.object({
  enabled: z.boolean().default(true).description('近况桥是否装配'),
  order: z.number().default(507).description('这段在提示词里的顺序'),
  limit: z.number().default(8).description('从另一条会话读几条对话'),
  freshMinutes: z.number().default(180).description('另一条会话多久内动过才算「刚才」'),
  sessionsRoot: z.string().default('').description('会话根目录（空=用 ~/.dsh/sessions）'),
  /**
   * 她的「真身会话」（20261107 晚上橘子定：只用一条，QQ 优先级最高）。
   * 除了这条自己，别的会话（界面里开的）都会把它的最近几句带进来——
   * 界面那边看得到 QQ 上刚说过的话；真身本身不受界面影响。
   *
   * 20261110 修：默认值原来写死 `xi-qq`，可 `xi-dialog` 的私聊会话默认是
   * `XI_PRIVATE_SESSION_ID || 'xi-main'`——两个默认值对不上，锚点找不到就整段不注入，
   * 「界面看到 QQ 近况」等于没生效。改成和 `xi-dialog` 同一个来源。
   */
  anchorSession: z
    .string()
    .default(process.env.XI_PRIVATE_SESSION_ID || 'xi-main')
    .description('真身会话 id（和 xi-dialog 的 privateSessionId 同一个；空=不锚定，就近取另一条）'),
});

/** @param {{ at: number, who: string, text: string }[]} turns */
function render(turns, peerLabel) {
  if (turns.length === 0) return '';
  const lines = turns.map((turn) => {
    const time = turn.at ? new Date(turn.at).toTimeString().slice(0, 5) : '';
    return `- ${time ? `${time} ` : ''}${turn.who}：${turn.text}`;
  });
  return `【你们刚在另一头说过】（${peerLabel}；这段是提醒你接得上，不是他这会儿说的话）\n${lines.join('\n')}`;
}

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const cfg = { enabled: true, order: 507, limit: 8, freshMinutes: 180, sessionsRoot: '', ...(config ?? {}) };
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-bridge] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-bridge] ${t}`),
    debug: () => {},
  };

  if (cfg.enabled === false) {
    log.info('近况桥没开——两条会话各聊各的');
    return;
  }

  let dispose = null;
  try {
    dispose = minePromptContext(ctx, {
      name: 'xi:bridge',
      order: Number(cfg.order ?? 507),
      required: false,
      text: (/** @type {any} */ context) => {
        try {
          const selfId = String(context?.agent?.session?.id ?? '');
          if (!selfId) return '';
          const anchor = String(cfg.anchorSession ?? '').trim();
          // 锚定了真身：除了真身自己，其余会话都把真身的最近几句带上（QQ 那份才是她）
          if (anchor && selfId === anchor) return '';
          const peer = anchor
            ? findSessionById({ id: anchor, root: cfg.sessionsRoot || undefined })
            : findPeerSession({ selfId, root: cfg.sessionsRoot || undefined });
          if (!peer) return '';
          const ageMs = Date.now() - peer.mtime;
          if (ageMs > Number(cfg.freshMinutes ?? 180) * 60_000) return '';
          const turns = readRecentTurns(peer.file, Number(cfg.limit ?? 8));
          if (turns.length === 0) return '';
          const isQq = /^(xi-main|xi-qq|private:)/.test(peer.id);
          return render(turns, isQq ? '来自 QQ' : '来自界面');
        } catch {
          return '';
        }
      },
    });
    log.info('近况桥已注册（每轮带上「另一条会话」最近几句）');
  } catch (error) {
    log.warn(`近况桥注册失败：${String(error)}`);
    return;
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof dispose === 'function') dispose();
    } catch {
      /* 忽略 */
    }
  });
}