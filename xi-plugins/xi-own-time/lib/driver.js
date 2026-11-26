// @ts-check
/**
 * 独处的「一轮」怎么开（**dry：只拼，不真的调模型**）
 *
 * 依据：设计文档 13.1 / 13.2 的核查结论。
 *   - 没有 system 注入的入口 → 用极短旁白（`role:'user'`，但内容明确「没人在跟你说话」）；
 *   - 会话必须是 `self:`，**不是** `private:`；
 *   - 不要在建完就归档：那是把刚建好的写句柄掐了，紧跟的 followup 会收尾、不调模型、输出 0 字
 *     （20261103 真宿主实测）；归档挪到**段结束**（`index.js` 的 `endSegment`）。
 *
 * 真正的 followup 在 index 里接；这里只保证「开段」这件事可离线验证。
 */
import { buildStartInput, vitalityLine } from './prompt.js';
import { segIdOf } from './timeline.js';

const pad = (n) => String(n).padStart(2, '0');

/** `self:<qq>:<yyyy-mm-dd>` —— 一天一条，跨零点归开始那天 */
export function selfSessionId(ownerQq, at = new Date()) {
  const d = new Date(at);
  return `self:${Number(ownerQq) || 0}:${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 开一段的完整计划（不执行）。
 * @param {{state:any, timeline:any, vitality:any, ownerQq:number, at?:Date, idleMinutes?:number, ownItems?:string[], budgetText?:string, hisRecent?:string, canMessage?:boolean, playHint?:string}} input
 */
export async function planStart(input) {
  const at = input.at ?? new Date();
  const seg = segIdOf(at);
  const sessionId = selfSessionId(input.ownerQq, at);

  const timelineText = (await input.timeline?.renderForPrompt?.({ days: 2 })) ?? '';
  const text = buildStartInput({
    at,
    idleMinutes: input.idleMinutes ?? 0,
    timeline: timelineText,
    ownItems: input.ownItems ?? [],
    vitalityDesc: vitalityLine(input.vitality?.get?.() ?? 80),
    budgetText: input.budgetText,
    hisRecent: input.hisRecent,
    canMessage: input.canMessage === true,
    playHint: input.playHint,
  });

  return {
    seg,
    sessionId,
    /**
     * 这一轮的输入（极短旁白 + 事实 + 她自己的过去）。
     * 归档不在这里做：段结束时才归档（建完就归档会掐掉写句柄，20261103 实测）。
     */
    input: text,
  };
}