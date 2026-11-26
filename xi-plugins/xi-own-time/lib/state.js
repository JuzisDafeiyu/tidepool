// @ts-check
/**
 * 独处状态机（纯逻辑，不碰 IO）
 *
 * 设计见 `md/migrate/空闲时间/空闲时间.md` 第三节。
 *
 *   running ──他说话──→ paused ──他说"去玩吧"──→ running（三选一）
 *      │                  └──他说"别玩了"──→ stopped（不能自己恢复）
 *      ├──她说算了/空输出──→ finished
 *      ├──发呆──→ quiet（还在，只是不出声）
 *      └──困了──→ nap / sleeping（sleeping 只认他叫醒）
 *
 * 关键约束（别写错）：
 *   1. `paused` 不是结束：手头的事**挂着**，放行后可以接着做；
 *   2. `stopped` 不能自己恢复；
 *   3. `sleeping` 只有 `wakeByOwner()` 能醒；普通消息只记账；
 *   4. 任何状态她都能自己收工（`finish`）。
 */

export const STATES = Object.freeze({
  idle: 'idle', // 没在自己的时间里
  running: 'running',
  quiet: 'quiet',
  paused: 'paused',
  stopped: 'stopped',
  nap: 'nap',
  sleeping: 'sleeping',
  finished: 'finished',
});

const RESUME_CHOICES = ['continue', 'switch', 'drop'];

/**
 * @param {{seg?: string, now?: () => number}} [opts]
 */
export function createOwnState(opts = {}) {
  const now = opts.now ?? Date.now;
  /** @type {any} */
  let s = {
    state: STATES.idle,
    seg: opts.seg ?? null,
    startedAt: null,
    lastActionAt: null,
    doing: null,
    pausedAt: null,
    stoppedBy: null,
    stoppedAt: null,
    finishedHow: null,
    updatedAt: now(),
  };

  const touch = (patch) => {
    s = { ...s, ...patch, updatedAt: now() };
    return { ...s };
  };

  return {
    get: () => ({ ...s, doing: s.doing ? { ...s.doing } : null }),
    state: () => s.state,
    isSleeping: () => s.state === STATES.sleeping,
    canReceiveMessages: () => s.state !== STATES.sleeping,

    /** 开一段（他放行时也走这里，不等空闲门槛） */
    start(seg) {
      return touch({
        state: STATES.running,
        seg: String(seg ?? s.seg ?? ''),
        startedAt: now(),
        lastActionAt: now(),
        doing: null,
        pausedAt: null,
        stoppedBy: null,
        stoppedAt: null,
        finishedHow: null,
      });
    },

    /** 她做了点什么：刷新"最后一次动作"（用来算预算提示与安全天花板） */
    did(doing) {
      return touch({
        state: s.state === STATES.idle ? STATES.running : s.state,
        lastActionAt: now(),
        ...(doing ? { doing } : {}),
      });
    },

    /** 发呆：还在，只是不出声 */
    quiet() {
      return touch({ state: STATES.quiet, lastActionAt: now() });
    },

    /** 他插话：手头的事挂起（不清空！） */
    pause() {
      return touch({ state: STATES.paused, pausedAt: now() });
    },

    /**
     * 他放行（"去玩吧 / 接着玩"）——只对 paused / stopped / idle 有效。
     * 放行后她仍然要自己选：接着原来的 / 换别的 / 算了。
     */
    release() {
      if (s.state !== STATES.paused && s.state !== STATES.stopped && s.state !== STATES.idle) {
        return { ok: false, reason: `现在不是能放行的状态（${s.state}）` };
      }
      const pending = s.doing;
      touch({ state: STATES.running, pausedAt: null, stoppedBy: null, stoppedAt: null, lastActionAt: now() });
      return { ok: true, pending, choices: [...RESUME_CHOICES] };
    },

    /** 放行后她自己的选择：接/换/算了 */
    choose(choice) {
      const pick = String(choice ?? '');
      if (!RESUME_CHOICES.includes(pick)) return { ok: false, reason: `不认识的选择：${pick}` };
      if (pick === 'drop') {
        touch({ state: STATES.finished, finishedHow: '想想还是算了', doing: null });
        return { ok: true, state: STATES.finished };
      }
      if (pick === 'switch') {
        const next = touch({ state: STATES.running, doing: null, lastActionAt: now() });
        return { ok: true, state: next.state };
      }
      if (pick === 'continue') {
        const next = touch({ state: STATES.running, lastActionAt: now() }); // doing 原样留着
        return { ok: true, state: next.state };
      }
      // drop 走上面
      return { ok: false, reason: '没处理的选择' };
    },

    /** 他说"别玩了"：停，且**不能自己恢复** */
    stop(by = '他') {
      return touch({ state: STATES.stopped, stoppedBy: String(by), stoppedAt: now() });
    },

    nap() {
      return touch({ state: STATES.nap, lastActionAt: now() });
    },

    /** 正式睡：只认他叫醒 */
    sleep() {
      return touch({ state: STATES.sleeping });
    },

    /** 他叫醒（"醒醒/起床"） */
    wakeByOwner() {
      if (s.state !== STATES.sleeping && s.state !== STATES.nap) {
        return { ok: false, reason: '她没在睡' };
      }
      touch({ state: STATES.running, lastActionAt: now() });
      return { ok: true };
    },

    /** 她自己收工 */
    finish(how = '自己收工') {
      return touch({ state: STATES.finished, finishedHow: String(how), doing: null });
    },

    /** 从盘上恢复（重启后她要知道"刚才在干嘛"） */
    restore(snapshot) {
      if (!snapshot || !snapshot.state) return { ok: false };
      const allowed = Object.values(STATES);
      if (!allowed.includes(snapshot.state)) return { ok: false };
      s = { ...s, ...snapshot, updatedAt: now() };
      // 重启后不该停在"运行中"：挂起，让她自己决定接不接
      if (s.state === STATES.running || s.state === STATES.quiet) s.state = STATES.paused;
      return { ok: true, state: s.state, doing: s.doing ?? null };
    },
  };
}