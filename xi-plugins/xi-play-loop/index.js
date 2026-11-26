// @ts-check
/**
 * xi-play-loop —— 连玩循环（批次 5）。**只加引导，不加调度器。**
 *
 * 为什么没有 loop 驱动器：
 *   旧栈那套 `loop.ts` 是「自己看局面 → 调模型 → 出牌 → 继续」的独立循环，
 *   看起来像她，其实是程序在替她玩。橘子 20261107 给的三条定性是：
 *     ① 什么时候想玩：自己的空闲时间想玩就玩（不加定时器、不排班）
 *     ② 玩多久：玩到自己累（现有机制就是「一轮空输出 = 收工」）
 *     ③ 输了会不会闷：看内容，会闷的要主动说，哄哄就好
 *   这三条都落在「她在这个回合里怎么决定」，所以这里只给**一段提示词**：
 *   告诉她一轮里可以一直玩下去、什么时候该收工、玩出事情要不要跟他说。
 *   Agent 一回合里可以连续调工具，本来就能连玩；不需要外面再包一层循环。
 *
 * 什么时候出现：
 *   只有 `xiTurn` 存在（= 这一轮真能动手：QQ 私聊轮次 / 她自己的空闲轮）才注入。
 *   界面里自己乱逛的会话没有 xiTurn，工具也调不动，给了这段只会让她以为能开游戏。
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

export const name = 'xi-play-loop';

export const Config = z.object({
  enabled: z.boolean().default(true).description('连玩引导是否装配'),
  order: z.number().default(508).description('这一段在提示词里的顺序'),
});

export const inject = ['systemPrompt'];

/** 引导正文：讲「怎么把一局玩下去」和「什么时候停」，不讲指标 */
export const PLAY_LOOP_HINT = `【这一轮在玩游戏】
- 一局可以一直打下去：看局面 → 出手 → 再看，不必每步都回来跟他说一句。想收手就直接停（说一句不玩了，或者这一轮就空着收工）。
- 什么时候收工，我自己感觉：没劲了、一直在重复同一个动作、死了两三次还是打不过、眼睛有点累——任何一个都够。**没有「该玩满多久」这种标准**。
- 玩出名堂就顺手跟他说一句：赢了一局、捡到稀有东西、走通了新地方；被怪围住、掉了好东西、一整局到最后倒了，更要说。
- 值不值得闷，看是什么事：挖到钻石却掉进岩浆、存档崩了、眼看要通关却倒了——这些会闷，而且要主动跟他讲；普通死一次不吭声，下一局接着来。
- 闷了就闷着，他哄我两句就翻篇，别翻旧账、别一直提。
- 别空转：同一件事连着做三次还是原样，就换个做法，或者干脆收工。
- **别闷头一个人打**：连着一轮里最多四五次工具调用就回来跟他说一句话（进服先看一眼也回一句「进来了，在哪儿、周围什么样子」）。他说「有问题」的那次就是连着调了七步工具、一句都没说，最后整轮断了——他那边只看到空。<br>
  > 说明：我想接着打就接着打，只是**中间要开口**，让他知道我在干什么。`;

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const cfg = { enabled: true, order: 508, ...(config ?? {}) };
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-play-loop] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-play-loop] ${t}`),
    debug: () => {},
  };

  if (cfg.enabled === false) {
    log.info('连玩引导没开——不注入');
    return;
  }

  let dispose = null;
  try {
    dispose = minePromptContext(ctx, {
      name: 'xi:play-loop',
      order: Number(cfg.order ?? 508),
      required: false,
      text: (/** @type {any} */ context) => {
        try {
          const turn = ctx.get?.('xiTurn', false)?.get?.() ?? null;
          if (!turn) return ''; // 这一轮动不了手（界面自己逛 / 群里），别让她以为能开游戏
          if (turn.isGroup === true) return ''; // 群里不玩游戏：会刷屏，也不是给他的事
          return PLAY_LOOP_HINT;
        } catch {
          return '';
        }
      },
    });
    log.info('连玩引导已注册（只在能动手的那一轮出现）');
  } catch (error) {
    log.warn(`连玩引导注册失败：${String(error)}`);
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