// @ts-check
/**
 * 收工回顾的提示词（等价搬自旧栈 `src/play/wrapup-prompt.ts`，28 号 B）
 *
 * 旧栈两处（MC / 杀戮尖塔）几乎逐字重复，抽成纯函数；这里再抽一次，加游戏只传名字。
 *
 * 口径不变（照抄旧栈）：
 *   - 挑 1~3 条值得记的用 `remember` 写进长期记忆；
 *   - 很普通的一天就少写或不写，别记流水；
 *   - 最后用她自己的语气说一句下线，**不许用「时间到了」「续玩次数用完了」这类系统措辞，也不许报轮数**。
 */

/**
 * @param {{ game:string, minutes:number, rounds:number, recentEvents?:string[], farewell?:string, memoryHint?:string }} input
 * @returns {string}
 */
export function buildWrapUpPrompt(input) {
  const events = (input.recentEvents ?? [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .slice(0, 5);
  const farewell = (input.farewell ?? '').trim() || '下线了';
  const hint = (input.memoryHint ?? '').trim() || '教训 / 发现 / 里程碑';

  /** @type {string[]} */
  const lines = [`（游戏刚结束）今天在 ${input.game} 里玩了 ${input.minutes} 分钟、${input.rounds} 轮。`];
  if (events.length > 0) lines.push(`这轮发生：${events.join('；')}。`);
  lines.push(
    `挑 1~3 条最值得记住的（${hint}）用 remember 写进长期记忆，用我自己的话说；` + '很普通的一天就少写或不写，别记流水。',
  );
  lines.push(
    `最后用一句话跟他说我${farewell}，用我自己的语气` + '（别用「时间到了」「续玩次数用完了」这种系统措辞，也别报轮数）。',
  );
  return lines.join('\n');
}