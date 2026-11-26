// @ts-check
/**
 * `play_history` 的合并逻辑（等价搬自旧栈 `src/play/tools.ts`）
 *
 * 一个入口 + 一个 `scope`，内部合并两个来源：
 *   - 游戏流水（`data/play/game-YYYYMMDD.jsonl`）
 *   - 玩手机的流水（`data/phone/play-YYYYMMDD.jsonl`）
 *
 * **为什么不是 game_history**：他问「十天前你在玩什么」时，不该让她先判断
 * 「这算游戏还是算玩手机」再挑工具。
 *
 * 三种问法：`days`（最近几天）/ `from`+`to`（某几天）/ `first`（第一次玩某个游戏）。
 * 读函数可注入——自检不碰真实数据目录。
 */
import { renderGameHistory, renderWhen } from './journal.js';

/** 默认一次最多给几条（别一口气吐几百条把她上下文挤爆） */
const DEFAULT_LIMIT = 20;

/**
 * @typedef {{game:string, at:number, minutes:number, rounds:number, did:string[], next?:string, intent?:string}} GameRoundRecord
 * @typedef {{readGames:(opts:any) => Promise<any[]>, readPhone:(opts:any) => Promise<Array<{at:number, lines:string[]}>>}} PlayHistoryDeps
 */

/** 手机流水转成统一形状，好和游戏流水按时间合并 */
function phoneAsRecord(round) {
  return { game: 'phone', at: round.at, minutes: 0, rounds: 0, did: round.lines };
}

/** `at` → `2026-10-29`（`first` 的回复里要给出具体日期） */
function isoDateOf(at) {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * 查流水并渲染成人话（纯逻辑，读函数可注入）。
 *
 * 边界都在这处理：`first` 只说游戏、`first` 必须给 `game`、没记录时**如实说记不清**。
 *
 * @param {{ scope?:'all'|'game'|'phone', game?:string, days?:number, from?:string, to?:string, first?:boolean, limit?:number }} input
 * @param {{ readGames?:any, readPhone?:any, now?:number }} [deps]
 * @returns {Promise<string>}
 */
export async function queryPlayHistory(input, deps = {}) {
  if (typeof deps.readGames !== 'function' || typeof deps.readPhone !== 'function') {
    throw new Error('queryPlayHistory 需要 readGames / readPhone');
  }
  const readGames = deps.readGames;
  const readPhone = deps.readPhone;
  const now = deps.now ?? Date.now();

  const scope = input.scope ?? 'all';
  const game = input.game && input.game.trim() ? input.game.trim() : undefined;
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIMIT, 1), 100);

  if (input.first && scope === 'phone') {
    return '手机流水没有「第一次」这个查法；问第一次玩某个游戏就写 scope=game + game=游戏名。';
  }
  if (input.first && !game) {
    return '问「第一次」得说清是哪个游戏（game=minecraft / spire / stardew）。';
  }

  /** @type {GameRoundRecord[]} */
  const rows = [];

  if (scope !== 'phone') {
    rows.push(
      ...(await readGames({
        ...(game ? { game } : {}),
        ...(input.days !== undefined ? { days: input.days } : {}),
        ...(input.from ? { from: input.from } : {}),
        ...(input.to ? { to: input.to } : {}),
        ...(input.first ? { first: true } : {}),
        limit,
      })),
    );
  }

  // `first` 只对游戏有意义，手机的记录不参与
  if (scope !== 'game' && !input.first) {
    const rounds = await readPhone({
      ...(input.days !== undefined ? { days: input.days } : {}),
      limit,
    });
    rows.push(...rounds.map(phoneAsRecord));
  }

  if (rows.length === 0) {
    if (input.first && game) {
      return `没找到第一次玩「${game}」的记录——可能那会儿流水还没开始记，就是记不清了。`;
    }
    const span =
      input.from || input.to
        ? `${input.from ?? '…'} ~ ${input.to ?? '…'}`
        : `最近 ${input.days ?? 10} 天`;
    return `${span}没有玩耍的流水记录（不是没玩过，就是没记下来）。`;
  }

  rows.sort((a, b) => b.at - a.at);
  const shown = rows.slice(0, limit);

  if (input.first && shown[0]) {
    return `第一次玩（${isoDateOf(shown[0].at)}，${renderWhen(shown[0].at, now)}）：\n${renderGameHistory(shown, now)}`;
  }
  return renderGameHistory(shown, now);
}

export { DEFAULT_LIMIT };