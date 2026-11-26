// @ts-check
/**
 * 寻路插件装配（从旧栈 `session.ts` 的 setupPathfinder 搬过来）
 *
 * 只用来「走过去」。不设 `blocksCantBreak` / `blocksToAvoid` 硬拦：
 * 拆不拆、踩不踩由她自己判断。
 */

/**
 * @param {any} bot
 * @param {{pathfinder:any, Movements:any}} mods
 * @param {{logger?:any}} [options]
 */
export function setupPathfinder(bot, mods, options = {}) {
  const logger = options.logger ?? {};
  try {
    if (!bot.pathfinder) bot.loadPlugin(mods.pathfinder);
    const movements = new mods.Movements(bot);
    movements.canOpenDoors = true;
    bot.pathfinder.setMovements(movements);

    /*
     * 1.21 客户端物理的落地判定会错：明明站在方块上，`onGround` 仍是 false。
     * 寻路因此在台阶前不发起跳跃、卡在原地。`mineflayer` 与 `mineflayer-pathfinder`
     * 都走 `bot.physics.simulatePlayer`，所以在每次模拟前补一刀：脚下有实心方块就认为落地。
     */
    const physics = bot.physics;
    if (physics && typeof physics.simulatePlayer === 'function') {
      const original = physics.simulatePlayer.bind(physics);
      physics.simulatePlayer = (state, world) => {
        try {
          const below = world.getBlock(state.pos.offset(0, -0.1, 0));
          if (below && below.boundingBox === 'block') state.onGround = true;
        } catch {
          /* 该块还没加载就先不修正 */
        }
        return original(state, world);
      };
    }
  } catch (error) {
    logger.warn?.(`[MC] 寻路插件没装上，走路会失败：${error instanceof Error ? error.message : String(error)}`);
  }
}