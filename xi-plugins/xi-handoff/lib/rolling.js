// @ts-check
/**
 * 会话滚动 Phase 2a 的「接线骨架」（不对宿主说话，全部可离线验）
 *
 * 它把三件地基串起来：
 *   `shouldRollover` 该不该换 → `nextSessionId` 换成哪条 → `markers` 把交接块排给新会话 → `map` 记住换了
 *
 * 原则（橘子 20261104 定的 B 方案 A1）：
 *   - **QQ 侧不动**：`private:<qq>` 永远是那一条，只换插件内部「当前 dsh 会话」；
 *   - **不清理**：旧会话文件原样留着，`recall_past` 还翻得到；
 *   - **失败不硬切**：这里只写文件，真建不出来的话，宿主那一步会失败，宿主照旧用旧会话。
 *
 * 默认 `rollover=false`（Phase 2a 先接线不启用），启用后才有实际行为。
 */

import { monthSessionId, shouldRollover } from './rollover.js';

/**
 * 换到哪一条：
 *   - 跨月了 → `xi-main:2026-11`
 *   - 同一个月又满了（阈值触发）→ `xi-main:2026-11-2`，再满 `-3`…（不抢下个月的 id）
 *
 * @param {string} current 当前会话 id
 * @param {string} base 基础 id（`xi-main`）
 * @param {Date|number} [at]
 */
export function nextSessionId(current, base, at = new Date()) {
  const now = String(current ?? '');
  const month = monthSessionId(base, at);
  if (now === month) return `${month}-2`;
  if (now.startsWith(`${month}-`)) {
    // 同个月已经排到 -2 / -3：接着往后排，别回头用 -2
    const suffix = Number(now.slice(month.length + 1)) || 1;
    return `${month}-${suffix + 1}`;
  }
  return month;
}

/**
 * @param {{
 *   map: { load: () => Promise<any>, current: (base: string) => string, roll: (base: string, next: string) => Promise<boolean>, ensure?: (base: string, at: number) => Promise<number> },
 *   markers: { stage: (sessionId: string, text: string, from: string) => Promise<boolean>, pending: (sessionId: string) => Promise<string>, consume: (sessionId: string) => Promise<boolean> },
 *   buildHandoff: (from: string) => Promise<string>,
 *   archive?: (sessionId: string) => Promise<void>,
 *   config?: { threshold?: number, maxAgeDays?: number, monthBoundary?: boolean },
 *   now?: () => number,
 *   logger?: { info?: (msg: string) => void, warn?: (msg: string) => void, debug?: (msg: string) => void },
 * }} options
 */
export function createSessionRoller(options) {
  const cfg = {
    threshold: Number(options.config?.threshold ?? 0.7),
    maxAgeDays: Number(options.config?.maxAgeDays ?? 45),
    monthBoundary: options.config?.monthBoundary !== false,
  };
  const now = options.now ?? Date.now;
  const log = options.logger ?? {};
  let loaded = false;

  const ensureLoaded = async () => {
    if (loaded) return;
    await options.map.load();
    loaded = true;
  };

  return {
    /** 这一条基础会话现在该落到哪个 dsh 会话 id */
    async resolve(base) {
      await ensureLoaded();
      // 第一次见到这条会话：记下「从什么时候开始算」，跨月 / 45 天才有个起点
      if (typeof options.map.ensure === 'function') await options.map.ensure(base, now());
      return options.map.current(base);
    },

    /**
     * 这一轮结束后判断：到点就换，并把交接块排给新会话（只排一次）。
     * 返回 null = 不换；返回 {from,to,reason} = 已换（下一轮 resolve 就会拿到新 id）。
     *
     * @param {{base: string, sessionId?: string, tokens?: number, contextWindow?: number}} input
     */
    async maybeRoll(input) {
      const base = String(input?.base ?? '').trim();
      if (!base) return null;
      await ensureLoaded();
      const current = options.map.current(base);
      const startedAt =
        typeof options.map.ensure === 'function' ? await options.map.ensure(base, now()) : now();

      const decision = shouldRollover({
        now: now(),
        createdAt: startedAt,
        tokens: Math.max(0, Number(input?.tokens) || 0),
        contextWindow: Math.max(0, Number(input?.contextWindow) || 0),
        threshold: cfg.threshold,
        maxAgeDays: cfg.maxAgeDays,
        monthBoundary: cfg.monthBoundary,
      });
      if (!decision.roll) return null;

      const next = nextSessionId(current, base, now());
      if (next === current) return null;

      /*
       * 交接块先排给新会话，再改映射：反过来的话中途失败就会「换了会话却没有交接」，
       * 新会话第一轮会像失忆。顺序不能换。
       */
      let text = '';
      try {
        text = String((await options.buildHandoff(current)) ?? '').trim();
      } catch (error) {
        log.warn?.(`交接块没织出来（照样换会话，新会话只是少一段）：${String(error)}`);
      }
      if (text) {
        const staged = await options.markers.stage(next, text, current);
        if (!staged) log.warn?.(`交接块落盘失败（${next}）：新会话第一轮少一段交接`);
      }
      const ok = await options.map.roll(base, next);
      if (!ok) {
        log.warn?.(`换会话没写成（${current} → ${next}），这轮继续用旧的`);
        return null;
      }
      /*
       * 20261125（橘子：「到一定大小自动归档，再新建一条，QQ 也接进去」）：
       * 换过去之后把旧会话归档——侧栏不留一长串，而且归档的会话宿主本来就不许再跑
       * 模型步（archived-session-gate），等于顺手加了把锁：旧的不会被误续上。
       * 归档失败不影响已经换好的映射（新会话照常用，只是侧栏多一条）。
       */
      if (typeof options.archive === 'function') {
        try {
          await options.archive(current);
          log.info?.(`旧会话已归档：${current}`);
        } catch (error) {
          log.warn?.(`归档旧会话失败（新会话照常用）：${String(error)}`);
        }
      }
      log.info?.(`换会话：${current} → ${next}（${decision.reason}）`);
      return { from: current, to: next, reason: decision.reason };
    },

    /** 新会话第一轮：取走待注入的交接块（取一次就清掉，橘子定「只注一次」） */
    async takePending(sessionId) {
      const id = String(sessionId ?? '').trim();
      if (!id) return '';
      let text = '';
      try {
        text = String((await options.markers.pending(id)) ?? '').trim();
      } catch (error) {
        log.debug?.(`读交接块失败（当没有）：${String(error)}`);
        return '';
      }
      if (!text) return '';
      try {
        await options.markers.consume(id);
      } catch (error) {
        log.warn?.(`交接块标记没清掉（下次不会再取，避免重复注入）：${String(error)}`);
      }
      return text;
    },
  };
}

/** 交接块贴在他那句话前面时的写法（标明不是他说的，免得她把这个当成他的原话） */
export function wrapHandoff(handoffText, userText) {
  const block = String(handoffText ?? '').trim();
  const said = String(userText ?? '').trim();
  if (!block) return said;
  return [
    '【交接｜上一段聊到哪】（这段是给你的摘要，不是他刚说的）',
    block,
    '【他这轮说】',
    said,
  ].join('\n');
}