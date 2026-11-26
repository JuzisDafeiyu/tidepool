// @ts-check
/**
 * 花钱的判定（等价搬自旧栈 `src/money/spend.ts`，去掉两处不再需要的东西）。
 *
 * **这里不碰真钱**：只做「检查 + 记账」，真要买还是他手动下单。
 * 代码里没有支付密钥、没有转账接口——模型幻觉再离谱也清空不了银行卡。
 *
 * 三道线（用户 20261027 定，一行不改）：
 *   - **单笔 ≤ 30 元** 且渠道在白名单 → 她自己就能定；
 *   - **超过 30 元** → 找他审批（不是直接拒）；
 *   - **渠道不在白名单** → 也找他审批。
 * 30 元那条线有讲究：文档里「她攒钱买 30 块 Steam 卡送他」正好卡在线上——想给他买礼物，不用求人。
 *
 * **不再搬的两处（20261106 记明）**：
 *   - `markSpendApproved` 那 5 分钟「过账窗口」：新栈手机域已经改成「一律拦付款」（`xi-phone/lib/payment.js`），
 *     没有窗口可开，也就没有窗口可验——等手机域那套要接回付款时一起设计，别在这里留个空钩子。
 *   - 旧的 `spend` 直接 `record` 到模块级账本；新栈账本是 `MoneyLedger` 实例，从参数进来。
 */

/** 默认单笔免批线（元） */
export const DEFAULT_SPEND_LIMIT_YUAN = 30;
/** 默认白名单渠道（小写）；`gift`（给他买礼物）永远放行 */
export const DEFAULT_WHITELIST = ['steam', 'bilibili', 'appstore', 'taobao', 'jd'];

/**
 * @param {{
 *   ledger: { balanceFen: () => number, record: (entry: any) => Promise<any>, getGoal: () => any },
 *   spendLimitYuan?: number,
 *   whitelist?: string[],
 *   ask?: { ask: (request: { kind: string, lines: string[] }) => Promise<'approve'|'reject'|'timeout'> } | null,
 *   onGoalReached?: (goal: any) => void,
 *   logger?: { info?: (t:string)=>void, warn?: (t:string)=>void },
 * }} deps
 * @returns {(input: { amountYuan: number, item: string, channel?: string }) => Promise<{ ok: boolean, reply: string }>}
 */
export function createSpend(deps) {
  const spendLimitYuan = Number(deps?.spendLimitYuan ?? DEFAULT_SPEND_LIMIT_YUAN);
  const whitelist = Array.isArray(deps?.whitelist) ? deps.whitelist.map((v) => String(v).toLowerCase()) : DEFAULT_WHITELIST;

  return async function spend(input) {
    const amountYuan = Number(input?.amountYuan);
    if (!Number.isFinite(amountYuan) || amountYuan <= 0) {
      return { ok: false, reply: '金额得是正数。' };
    }

    const item = String(input?.item ?? '').trim() || '没写买什么';
    const channel = String(input?.channel ?? 'unknown').trim().toLowerCase();
    const amountFen = Math.round(amountYuan * 100);

    const overLimit = amountYuan > spendLimitYuan;
    const inWhitelist = whitelist.includes(channel) || channel === 'gift';

    /*
     * **先看钱够不够，再决定要不要惊动他**。
     * 顺序反了的话：她要买 500 的、余额只有 10，你也收到一条审批，
     * 批完才发现「钱不够」——白批一次，还显得莫名其妙。
     */
    const balanceFen = Number(deps.ledger.balanceFen());
    if (amountFen > balanceFen) {
      const short = ((amountFen - balanceFen) / 100).toFixed(2);
      return { ok: false, reply: `余额不够，还差 ${short} 元。想买就攒几周，或者先跟他借。` };
    }

    // 需要他点头的两种情况
    if (overLimit || !inWhitelist) {
      const why = overLimit
        ? `超过 ${spendLimitYuan} 元的单笔免批线`
        : `「${channel}」不在白名单里`;

      if (!deps.ask) {
        return { ok: false, reply: `${why}，这个得他点头——现在问不到他，先别买。` };
      }

      const result = await deps.ask.ask({
        kind: 'spend',
        lines: [
          `【花钱审批】她想买：${item}`,
          `金额：${amountYuan.toFixed(2)} 元（${channel === 'gift' ? '给他买礼物' : channel}）`,
          `为什么要问你：${why}`,
          '（回「同意」或「拒绝」；回别的我就当你在聊天，这事 30 分钟后作废）',
        ],
      });

      if (result === 'reject') return { ok: false, reply: '他没同意，这次没买。' };
      if (result === 'timeout') return { ok: false, reply: '等了一会儿没回，这次作废了（要买就再说一次）。' };
    }

    let saved;
    try {
      saved = await deps.ledger.record({
        kind: 'expense',
        amountFen,
        category: 'spend',
        note: `${item}（${channel === 'gift' ? '给他买礼物' : channel}）`,
        ...(overLimit || !inWhitelist ? { approvedBy: '他' } : {}),
      });
    } catch (error) {
      return { ok: false, reply: String(error?.message ?? error) };
    }

    deps.logger?.info?.(`花钱：${item} ${amountYuan.toFixed(2)} 元（${channel}），余 ${(Number(saved?.balanceAfter ?? 0) / 100).toFixed(2)}`);

    /*
     * 13 号 §1：钱只在「买到自己想买的东西」时才让她开心（win +3）。
     * 普通花钱**不触发**——用户口径「没有所谓的花钱就开心」。
     * 命中判据：攒钱目标里的那件（item 含目标名）或金额够目标价。
     */
    try {
      const goal = deps.ledger.getGoal?.();
      if (goal && ((goal.item && item.includes(String(goal.item))) || amountFen >= Number(goal.priceFen ?? Infinity))) {
        deps.onGoalReached?.(goal);
      }
    } catch {
      /* 情绪没接上就算了 */
    }

    return {
      ok: true,
      reply:
        `记上了：${item} ${amountYuan.toFixed(2)} 元，现在还剩 ${(Number(saved?.balanceAfter ?? 0) / 100).toFixed(2)}。` +
        '手机付款那一下得他自己按——回头跟他说一声。',
    };
  };
}