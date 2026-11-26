// @ts-check
/**
 * 手机「干活 / 自己玩」的会话状态机
 * 照旧栈 `src/phone/play-session.ts` + `src/agent/phone-busy.ts` 等价搬迁。
 *
 * 三态 + 停手开关：
 *   idle     待命
 *   working  手头有活（手机）：活干完一律回 idle
 *   playing  正在自己玩
 *
 * 三条硬规则：
 *   1. working 结束绝不自动转 playing —— 想玩必须重新过 enterPlaying 的门槛；
 *   2. 没人叫她玩时（explicit=false），必须距上一次活干完超过 idleMs；
 *   3. 喊停之后 stopped 一直挂着，只有明确的「去玩 / 继续」才解开。
 *
 * 与旧栈的差别（迁移期登记）：旧栈 `hasHandsBusy` 还看 pc / dsh 的忙标记；
 * 新栈这两个域还没搬，这里只看手机。等它们搬来时再挂回来，语义不变。
 */

/**
 * @param {{browse:{begin:(s:string)=>void,end:(s:string)=>void}}} deps
 */
export function createPlaySession(deps) {
  /** @type {Map<string, {mode:'idle'|'working'|'accompany'|'playing', lastUserAt:number, lastWorkEndAt:number, playingSince:number, stopReason:string, ownerTurnId?:string}>} */
  const sessions = new Map();
  /** @type {Map<string, string>} 挂起的会话：sessionId -> 原因 */
  const pausedSessions = new Map();

  /** 某一轮正在操作手机（按轮次记，整轮都算忙） */
  /** @type {Map<string, Set<string>>} */
  const busyTurns = new Map();
  /** 被橘子喊停的会话 */
  /** @type {Set<string>} */
  const stoppedSessions = new Set();

  function ensure(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        mode: 'idle',
        lastUserAt: 0,
        // 从「进程启动」开始算：不然一开机就满足空闲门槛，立刻自己玩起来
        lastWorkEndAt: Date.now(),
        playingSince: 0,
        stopReason: '',
      };
      sessions.set(sessionId, state);
    }
    return state;
  }

  const api = {
    /** 他发来一条消息 */
    noteUserMessage(sessionId, at = Date.now()) {
      ensure(sessionId).lastUserAt = at;
    },

    /** 手上有活了 */
    enterWorking(sessionId, turnId) {
      const state = ensure(sessionId);
      if (state.mode === 'accompany') return;
      if (state.mode === 'playing') {
        state.playingSince = 0;
        deps.browse.end(sessionId);
      }
      state.mode = 'working';
      state.ownerTurnId = turnId;
    },

    /** 活干完了：一律回 idle */
    finishWorking(sessionId, turnId, at = Date.now()) {
      const state = ensure(sessionId);
      if (state.mode !== 'working') return;
      if (turnId !== undefined && state.ownerTurnId !== undefined && state.ownerTurnId !== turnId) {
        return;
      }
      state.mode = 'idle';
      state.lastWorkEndAt = at;
      state.ownerTurnId = undefined;
    },

    /** 现在是不是闲着 */
    isIdle(sessionId) {
      return ensure(sessionId).mode === 'idle';
    },

    /** 手机有没有一件在手上 */
    hasHandsBusy(sessionId) {
      return api.isPhoneBusy(sessionId);
    },

    /**
     * 申请进入「自己玩」
     * @param {string} sessionId
     * @param {{explicit?:boolean, idleMs?:number, at?:number, turnId?:string}} [options]
     * @returns {boolean}
     */
    enterPlaying(sessionId, options = {}) {
      const state = ensure(sessionId);
      const at = options.at ?? Date.now();

      if (state.stopReason) return false;
      if (state.mode === 'playing') return true;
      if (state.mode === 'accompany') return false;
      if (api.hasHandsBusy(sessionId)) return false;

      if (!options.explicit) {
        const idleMs = options.idleMs ?? 0;
        if (idleMs > 0 && api.idleForMs(sessionId, at) < idleMs) return false;
      }

      state.mode = 'playing';
      state.playingSince = at;
      state.ownerTurnId = options.turnId;
      deps.browse.begin(sessionId);
      return true;
    },

    /** 玩完了 */
    finishPlaying(sessionId, turnId, at = Date.now()) {
      const state = ensure(sessionId);
      if (state.mode !== 'playing') return;
      if (turnId !== undefined && state.ownerTurnId !== undefined && state.ownerTurnId !== turnId) {
        return;
      }
      state.mode = 'idle';
      state.lastWorkEndAt = at;
      state.playingSince = 0;
      state.ownerTurnId = undefined;
      deps.browse.end(sessionId);
    },

    /** 现在是不是在玩 */
    isPlaying(sessionId) {
      return ensure(sessionId).mode === 'playing';
    },

    /** 被分享决策 / 插话打断后，给她一轮自由时间 */
    resumePlaying(sessionId, turnId, at = Date.now()) {
      const state = ensure(sessionId);
      if (state.stopReason) return false;
      if (state.mode === 'playing') return true;
      if (state.mode === 'accompany') return false;
      if (api.hasHandsBusy(sessionId)) return false;
      state.mode = 'playing';
      state.playingSince = at;
      state.ownerTurnId = turnId;
      deps.browse.begin(sessionId);
      return true;
    },

    /** 预留：陪他玩（游戏插件接进来之前没有调用方） */
    enterAccompany(sessionId) {
      const state = ensure(sessionId);
      if (state.stopReason) return false;
      state.mode = 'accompany';
      state.playingSince = 0;
      return true;
    },

    exitAccompany(sessionId, at = Date.now()) {
      const state = ensure(sessionId);
      if (state.mode !== 'accompany') return;
      state.mode = 'idle';
      state.lastWorkEndAt = at;
    },

    isAccompanying(sessionId) {
      return ensure(sessionId).mode === 'accompany';
    },

    /** 当前状态（排查用） */
    getMode(sessionId) {
      return ensure(sessionId).mode;
    },

    /** 这一轮已经玩了多久 */
    playingForMs(sessionId, at = Date.now()) {
      const state = ensure(sessionId);
      return state.playingSince > 0 ? at - state.playingSince : 0;
    },

    /** 他喊停：硬开关，立即生效 */
    noteStop(sessionId, reason = '', at = Date.now()) {
      const state = ensure(sessionId);
      state.mode = 'idle';
      state.playingSince = 0;
      state.lastWorkEndAt = at;
      state.stopReason = reason || 'stop';
      deps.browse.end(sessionId);
    },

    /** 他明确说「去玩 / 继续」：才解停 */
    noteResume(sessionId) {
      ensure(sessionId).stopReason = '';
    },

    /** 是不是刚被喊停 */
    isStopped(sessionId) {
      return ensure(sessionId).stopReason !== '';
    },

    /** 插话来了：先回话，手机暂停 */
    requestPause(sessionId, reason = 'interject') {
      pausedSessions.set(sessionId, reason);
    },

    clearPause(sessionId) {
      pausedSessions.delete(sessionId);
    },

    isPauseRequested(sessionId) {
      return pausedSessions.has(sessionId);
    },

    pauseReason(sessionId) {
      return pausedSessions.get(sessionId);
    },

    /** 手上没活多久了 */
    idleForMs(sessionId, at = Date.now()) {
      return Math.max(0, at - ensure(sessionId).lastWorkEndAt);
    },

    /** 她现在能不能自己找事做 */
    canSelfActivity(sessionId, options) {
      const state = ensure(sessionId);
      if (state.mode !== 'idle') return false;
      if (pausedSessions.has(sessionId)) return false;
      if (api.hasHandsBusy(sessionId)) return false;
      return api.idleForMs(sessionId, options.at) >= options.idleMs;
    },

    /* ── phone-busy（旧栈 src/agent/phone-busy.ts） ── */

    markPhoneBusy(sessionId, turnId) {
      let turns = busyTurns.get(sessionId);
      if (!turns) {
        turns = new Set();
        busyTurns.set(sessionId, turns);
      }
      turns.add(turnId);
    },

    releasePhoneTurn(turnId) {
      for (const [sessionId, turns] of busyTurns) {
        turns.delete(turnId);
        if (turns.size === 0) busyTurns.delete(sessionId);
      }
    },

    /** 一轮结束：按会话清掉忙碌标记（新栈一次只有一轮，按会话清等价） */
    releaseSession(sessionId) {
      busyTurns.delete(sessionId);
    },

    isPhoneBusy(sessionId) {
      if (!sessionId) return false;
      const turns = busyTurns.get(sessionId);
      return (turns?.size ?? 0) > 0;
    },

    hasAnyPhoneBusy() {
      return busyTurns.size > 0;
    },

    markPhoneStopped(sessionId) {
      stoppedSessions.add(sessionId);
    },

    clearPhoneStopped(sessionId) {
      stoppedSessions.delete(sessionId);
    },

    isPhoneStopped(sessionId) {
      return stoppedSessions.has(sessionId);
    },
  };

  return api;
}