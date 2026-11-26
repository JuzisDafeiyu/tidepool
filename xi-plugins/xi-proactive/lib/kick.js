// @ts-check
/**
 * 「画完了，要不要现在就叫醒她」的判定（纯函数，能离线测）
 *
 * 用户 20261103 要求：结果要**她自己说**；而只等下一轮，他不说话就一直没动静。
 * 所以出图 / 失败时问一句要不要叫醒一个主动轮。
 *
 * **分寸**（全是「别变成进度播报机器人」）：
 *   - 空闲活动没开 → 不叫（退回下一轮由 `xi:image` 段带给她）；
 *   - 她在睡 / 免打扰时段 → 不叫；
 *   - 已经排了一次 → 不叠加；
 *   - 她正在跑（已经在自言自语）→ 不打断，那段自然会看到结果；
 *   - 他 60 秒内刚说过话 → 不叫，他自己的下一轮就会看到；
 *   - 30 秒内刚叫过 → 不叫（画连发时不刷屏）。
 */
export function decideImageKick(input) {
  const {
    enabled,
    running,
    sleeping,
    quiet,
    pending,
    msSinceActivity,
    now,
    lastKickAt,
    kickCooldownMs = 30_000,
    quietActivityMs = 60_000,
    delayMs = 6_000,
  } = input ?? {};

  if (!enabled) return { kick: false, why: '空闲活动没开（结果等下一轮带给她）' };
  if (sleeping) return { kick: false, why: '她在睡，不叫' };
  if (quiet) return { kick: false, why: '免打扰时段，不叫' };
  if (pending) return { kick: false, why: '已经排了一次，不叠加' };
  if (running) return { kick: false, why: '她正在那一段里，不打断' };
  if (Number(msSinceActivity) < quietActivityMs) return { kick: false, why: '他刚说过话，下一轮自然看到' };
  if (lastKickAt && Number(now) - Number(lastKickAt) < kickCooldownMs) {
    return { kick: false, why: '刚叫过，别刷屏' };
  }
  return { kick: true, delayMs: Math.max(1_000, Number(delayMs)), why: '结果出来了，叫醒她' };
}