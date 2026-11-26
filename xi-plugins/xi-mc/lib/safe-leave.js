// @ts-check
/**
 * 安全下线（善后）——等价搬自旧栈 `src/minecraft/safe-leave.ts`
 *
 * 下线本身安全，但下次上线还在原地：在矿洞 / 怪堆 / 岩浆边下线，下次一上来就挨打。
 * 所以先回「家」（笔记里的 home）再退；走不到（跨维度 / 路被堵 / 超时）就原地退，
 * 总比硬走回家路上被打死强。
 *
 * 回家**之前**记 interrupted：下次上线由 brief 提示「上次停在这」，
 * 要不要回去继续由她自己定，不自动续。
 */

/**
 * @param {{session:any, actions:any, notes?:any, world?:string, reason?:string, logger:any}} input
 */
export async function leaveSafely(input) {
  const { session, actions, notes, logger } = input;
  const world = String(input.world ?? '');
  const reason = String(input.reason ?? 'leave');
  let note = null;

  if (notes && world) {
    try {
      note = await notes.load(world);
    } catch (error) {
      logger?.warn?.(`[MC] 下线前笔记读不出来：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const snap = session.snapshot();
  if (note && snap?.position) {
    note.interrupted = {
      x: Math.round(snap.position.x),
      y: Math.round(snap.position.y),
      z: Math.round(snap.position.z),
      dimension: snap.dimension,
      at: new Date().toISOString(),
    };
    try {
      await notes.save(note);
    } catch (error) {
      logger?.warn?.(`[MC] 打断现场没记上：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const home = note?.home;
  if (home && actions) {
    try {
      await actions.goto(home.x, home.y, home.z, 1, false);
      await session.disconnect(reason);
      return '先回到家了，然后下线了。';
    } catch (error) {
      logger?.warn?.(`[MC] 下线前回家失败，原地退出：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  await session.disconnect(reason);

  if (note?.interrupted) {
    return `下线了。（没记 home，下次上线还在 ${note.interrupted.x}, ${note.interrupted.y}, ${note.interrupted.z}——跑远之前先 mc_note 记个家，下次就能安全下线）`;
  }
  return '下线了。';
}