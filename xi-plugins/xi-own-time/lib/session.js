// @ts-check
/**
 * 一段「她自己的时间」的账本：状态机 + 时间线 + 活力，三样一起动。
 *
 * 为什么单独一层：状态机、时间线、活力各自是纯的，但「开一段」必须同时做三件事
 * （`state.start` / 时间线记 `start` / 交回 seg 与 sessionId），漏一件就会「状态在跑但没痕迹」
 * 或者「有痕迹但状态没动」。这一层把这三种写法**绑成一个动作**，也让离线自检能直接跑它。
 *
 * 设计见 `md/migrate/空闲时间/空闲时间.md` 第三、四、七节。
 * 这层**不碰模型、不碰宿主**：开轮由 `index.js` 接，这里只管「记账」。
 */
import { segIdOf } from './timeline.js';
import { selfSessionId } from './driver.js';

/**
 * @param {{
 *   state: any,
 *   timeline: any,
 *   vitality: any,
 *   ownerQq: number|string,
 *   sharedSessionId?: string,
 *   now?: () => number,
 * }} deps
 */
export function createOwnSession(deps) {
  const state = deps.state;
  const timeline = deps.timeline;
  const vitality = deps.vitality;
  const ownerQq = Number(deps.ownerQq) || 0;
  const now = deps.now ?? Date.now;

  /** 时间线写不进去只记日志，绝不打断她（append 自己已经兜了，这里再兜一次是防 timeline 没装） */
  const write = async (event) => {
    try {
      return await timeline?.append?.({ at: now(), ...event });
    } catch {
      return null;
    }
  };

  /** 这一段的会话 id：配了共用会话就用它，否则 `self:<qq>:<日期>`（**不是** private:） */
  const shared = String(deps.sharedSessionId ?? '').trim();
  const sessionOf = (seg) => {
    if (shared) return shared;
    const at = segAt(seg);
    return selfSessionId(ownerQq, at);
  };

  /** seg（20261103-1520）→ Date；解析不出来就用现在 */
  function segAt(seg) {
    const text = String(seg ?? '');
    const match = text.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/);
    if (!match) return new Date(now());
    const [, y, mo, d, h, mi] = match;
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  }

  return {
    snapshot: () => state.get(),
    stateName: () => state.state(),
    sessionOf,
    segAt,

    /**
     * 开一段。`note` 是开这一段的原因（他多久没说话 / 他放行），会进时间线。
     * @param {{idleMinutes?: number, note?: string, at?: Date}} [input]
     */
    async begin(input = {}) {
      const at = input.at ?? new Date(now());
      const seg = segIdOf(at);
      const before = state.state();
      if (['running', 'quiet', 'paused', 'sleeping', 'nap'].includes(before)) {
        return { ok: false, reason: `已经在自己的时间里（${before}）`, seg: state.get().seg };
      }
      const snapshot = state.start(seg);
      await write({
        kind: 'start',
        seg,
        note: String(input.note ?? (input.idleMinutes ? `他 ${Math.round(input.idleMinutes)} 分钟没说话` : '')),
      });
      return { ok: true, seg, sessionId: sessionOf(seg), snapshot };
    },

    /** 她做了点什么（进时间线 + 扣活力） */
    async did(what, kind = 'idle', minutes = 0) {
      const seg = state.get().seg;
      const text = String(what ?? '').trim();
      if (!text) return null;
      state.did({ desc: text });
      const consumed = vitality?.consume?.(kind, minutes) ?? null;
      await write({ kind: 'did', seg, what: text.slice(0, 200) });
      return consumed;
    },

    /**
     * 只更新「手头在做什么」，不写时间线、不扣活力。
     * 给工具调用中途用：他这时插话，pause() 才能记住她正在用哪个工具。
     */
    noteDoing(what) {
      const text = String(what ?? '').trim();
      if (!text) return null;
      state.did({ desc: text.slice(0, 200) });
      return state.get().doing;
    },

    /** 她自己写的想法（不进他的会话） */
    async thought(what, why) {
      const seg = state.get().seg;
      await write({ kind: 'thought', seg, what: String(what ?? '').slice(0, 300), why });
    },

    /** 他插话：手头的事**挂着**，不清空 */
    async pause(by = '他') {
      const before = state.get();
      if (before.state !== 'running' && before.state !== 'quiet') return { ok: false };
      state.pause();
      await write({
        kind: 'interrupted',
        seg: before.seg,
        by: String(by),
        doing: before.doing ?? null,
      });
      return { ok: true, pending: before.doing ?? null };
    },

    /** 他放行：立刻能继续（不设门槛），三选一由她 */
    async release() {
      const result = state.release();
      if (!result.ok) return result;
      await write({ kind: 'resume', seg: state.get().seg, choices: result.choices });
      return result;
    },

    /** 他说别玩了：停，且不能自己恢复 */
    async stop(by = '他') {
      const before = state.get();
      state.stop(by);
      await write({ kind: 'stopped', seg: before.seg, by: String(by) });
      return { ok: true };
    },

    /** 她自己收工 */
    async finish(how = '自己收工') {
      const before = state.get();
      state.finish(how);
      await write({ kind: 'end', seg: before.seg, how: String(how) });
      return { ok: true };
    },

    /** 睡一觉（活力按小时回到起点，容量封 100） */
    async sleep(hours) {
      const before = state.get();
      const result = vitality?.sleep?.(hours) ?? null;
      state.sleep();
      await write({ kind: 'sleep', seg: before.seg, hours: Number(hours) || 0, value: result?.value });
      return result;
    },

    /** 他叫醒 */
    async wake(by = '他') {
      const before = state.get();
      const result = state.wakeByOwner();
      if (result.ok) await write({ kind: 'wake', seg: before.seg, by: String(by) });
      return result;
    },

    /** 安全天花板：连续 N 小时没有任何动作 → 该收工（只回答「该不该」，动手由调用方） */
    ceilingReached(hours = 6) {
      const snapshot = state.get();
      const last = Number(snapshot.lastActionAt ?? snapshot.startedAt ?? 0);
      if (!last) return false;
      return now() - last >= Math.max(1, Number(hours) || 6) * 3_600_000;
    },

    /** 这一段的会话要不要归档（侧栏别冒出「她自己」的假对话） */
    shouldArchive: () => true,
  };
}