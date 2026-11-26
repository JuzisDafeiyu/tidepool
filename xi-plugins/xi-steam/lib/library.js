// @ts-check
/**
 * Steam 库存查询（等价搬自旧栈 `src/steam/library.ts`）。
 *
 * 目的：让她知道「橘子库里有哪些游戏」，想玩先查库里有没有——已有的别重复买。
 * 用 Steam Web API 的 GetOwnedGames 实时查（他买新游戏后下次就能看到）。
 *
 * 只读：不购买、不启动、不卸载。密钥和 Steam ID 只从配置读，不打日志。
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const GET_OWNED = 'https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/';

/**
 * @typedef {{ appId: number, name: string, playtimeMinutes: number, source?: 'self'|'family' }} OwnedGame
 * @typedef {{ fetchedAt: number, games: OwnedGame[] }} LibraryCache
 */

/**
 * @param {string} cacheFile
 * @returns {Promise<LibraryCache|null>}
 */
async function loadCache(cacheFile) {
  try {
    const raw = await readFile(cacheFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.fetchedAt === 'number' && Array.isArray(parsed?.games)) {
      return { fetchedAt: parsed.fetchedAt, games: parsed.games };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * @param {string} cacheFile
 * @param {LibraryCache} cache
 */
async function saveCache(cacheFile, cache) {
  try {
    await mkdir(dirname(cacheFile), { recursive: true });
    await writeFile(cacheFile, JSON.stringify(cache), 'utf8');
  } catch {
    /* 缓存写不上就算了，下次再查 */
  }
}

/**
 * 查「橘子拥有哪些游戏」。
 *
 * **默认走缓存**（不调 API）：第一次查了之后存下来，之后用缓存。
 * 橘子说他买了新游戏时，用 `refresh=true` 强制重新查一次、刷新缓存。
 *
 * @param {{ apiKey: string, steamId64: string, familyIds: string[], steamappsDir: string, cacheFile: string, refresh?: boolean, logger?: any, fetchImpl?: typeof fetch }} input
 * @returns {Promise<OwnedGame[] | null>} 查不到返回 null（没配 key/id / 网络 / 隐私没公开 / 接口变）
 */
export async function fetchOwnedGames(input) {
  const detailed = await fetchOwnedGamesDetailed(input);
  return detailed.games;
}

/**
 * 查库存，并且**说清这次拿到的是不是完整的一份**。
 *
 * 20261105（X2）：`fetchRemote` 超时 / HTTP 失败会返回 null，而原来的实现不管三七二十一
 * 把「只拿到一部分」的结果也 `saveCache` 了——好缓存被残档覆盖，下一次读缓存就只剩十几款
 * （真机三次 15 / 53 / 63 就是这么来的）。现在：
 *   - 只要有一次没拿到（自己或任一家庭成员），**本次不写主缓存**；
 *   - 手里有完整缓存就退回缓存（数字稳定），没有就如实返回这半份，并标 `complete: false`。
 *
 * @param {{ apiKey: string, steamId64: string, familyIds: string[], steamappsDir: string, cacheFile: string, refresh?: boolean, logger?: any, fetchImpl?: typeof fetch }} input
 * @returns {Promise<{ games: OwnedGame[], complete: boolean, fromCache: boolean }>}
 */
export async function fetchOwnedGamesDetailed(input) {
  // 缓存命中（不强制刷新）
  const cached = await loadCache(input.cacheFile);
  if (!input.refresh && cached && cached.games.length > 0) {
    return { games: cached.games, complete: true, fromCache: true };
  }

  // 1. 橘子自己的（API）
  const self = await fetchRemote({ apiKey: input.apiKey, steamId64: input.steamId64, logger: input.logger, fetchImpl: input.fetchImpl });
  let complete = self !== null;

  // 2. 家庭组成员的（API）—— GetOwnedGames 只返回「自己买的」，共享的要查成员
  /** @type {OwnedGame[]} */
  const family = [];
  for (const id of input.familyIds) {
    const games = await fetchRemote({ apiKey: input.apiKey, steamId64: id, logger: input.logger, fetchImpl: input.fetchImpl });
    if (games) {
      family.push(...games.map((game) => ({ ...game, source: /** @type {'family'} */ ('family') })));
    } else {
      complete = false;
    }
  }

  // 3. 本地已下载的（appmanifest，含家庭组已下载的，用 LastOwner 区分）
  const local = await readLocalGames(input.steamappsDir, input.steamId64);

  const merged = mergeGames([
    ...(self ?? []).map((game) => ({ ...game, source: /** @type {'self'} */ ('self') })),
    ...family,
    ...local,
  ]);

  if (complete && merged.length > 0) {
    await saveCache(input.cacheFile, { fetchedAt: Date.now(), games: merged });
    return { games: merged, complete: true, fromCache: false };
  }

  if (!complete) {
    input.logger?.debug(`这次没拿全（自己=${self ? 'ok' : 'null'}，家庭 ${family.length} 条）——不覆盖缓存`);
    if (cached && cached.games.length > 0) {
      return { games: cached.games, complete: false, fromCache: true };
    }
  }

  return { games: merged, complete, fromCache: false };
}

/**
 * 读本地 steamapps 的 appmanifest：拿到「已下载」的游戏（含家庭组共享后下载的）。
 *
 * `LastOwner` 标记游戏归谁：等于橘子自己 → self；不等于（家庭组成员）→ family。
 * 读不到目录就返回空（Steam 没装这 / 路径不对，不报错）。
 *
 * @param {string} steamappsDir
 * @param {string} selfSteamId
 * @returns {Promise<OwnedGame[]>}
 */
export async function readLocalGames(steamappsDir, selfSteamId) {
  try {
    const files = await readdir(steamappsDir);
    /** @type {OwnedGame[]} */
    const games = [];
    for (const file of files) {
      if (!file.startsWith('appmanifest_') || !file.endsWith('.acf')) continue;
      const raw = await readFile(join(steamappsDir, file), 'utf8');
      const appId = /"appid"\s+"(\d+)"/.exec(raw)?.[1];
      const name = /"name"\s+"([^"]+)"/.exec(raw)?.[1];
      const owner = /"LastOwner"\s+"(\d+)"/.exec(raw)?.[1];
      if (!appId || !name) continue;
      const source = owner && owner !== selfSteamId ? /** @type {'family'} */ ('family') : /** @type {'self'} */ ('self');
      games.push({ appId: Number(appId), name, playtimeMinutes: 0, source });
    }
    return games;
  } catch {
    return [];
  }
}

/**
 * 合并去重：同一 appId 只留一条（自己优先于家庭组；playtime 取最大）。
 * @param {OwnedGame[]} games
 * @returns {OwnedGame[]}
 */
export function mergeGames(games) {
  /** @type {Map<number, OwnedGame>} */
  const map = new Map();
  for (const game of games) {
    const existing = map.get(game.appId);
    if (!existing) {
      map.set(game.appId, game);
      continue;
    }
    // 自己拥有的优先（同一个游戏，家庭组和自己都算时，标成自己的）
    if (game.source === 'self' && existing.source !== 'self') {
      map.set(game.appId, game);
    } else {
      map.set(game.appId, {
        ...existing,
        playtimeMinutes: Math.max(existing.playtimeMinutes, game.playtimeMinutes),
      });
    }
  }
  // 旧的按 playtime 降序（sort 稳定性无所谓的场景，和旧栈一致）
  return [...map.values()].sort((a, b) => b.playtimeMinutes - a.playtimeMinutes);
}

/**
 * @param {{ apiKey: string, steamId64: string, logger?: any, fetchImpl?: typeof fetch }} input
 * @returns {Promise<OwnedGame[] | null>}
 */
async function fetchRemote(input) {
  const key = input.apiKey.trim();
  const steamId = input.steamId64.trim();
  if (!key || !steamId) return null;

  const doFetch = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);

  try {
    const url =
      `${GET_OWNED}?key=${encodeURIComponent(key)}&steamid=${encodeURIComponent(steamId)}` +
      '&include_appinfo=1&include_played_free_games=1&format=json';
    const res = await doFetch(url, { signal: controller.signal });
    if (!res.ok) {
      input.logger?.debug(`查 Steam 库存返回 ${res.status}`);
      return null;
    }

    /** @type {any} */
    const data = await res.json();
    const games = (data?.response?.games ?? [])
      .filter((/** @type {any} */ game) => typeof game.appid === 'number' && game.appid > 0)
      .map((/** @type {any} */ game) => ({
        appId: game.appid,
        name: game.name || `App ${game.appid}`,
        playtimeMinutes: game.playtime_forever ?? 0,
      }))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => b.playtimeMinutes - a.playtimeMinutes);

    return games;
  } catch (error) {
    input.logger?.debug(
      '查 Steam 库存失败（静默降级）:',
      error instanceof Error ? error.message : error,
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 按关键词搜库里有没有。
 *
 * 空关键词返回「最近玩过的 / 有玩过的」前几款；
 * 有关键词按名字模糊匹配（大小写不敏感）。
 *
 * @param {OwnedGame[]} games
 * @param {string} keyword
 * @param {number} [limit]
 * @returns {OwnedGame[]}
 */
export function searchOwnedGames(games, keyword, limit = 10) {
  const k = String(keyword ?? '').trim().toLowerCase();
  if (!k) {
    // 空关键词：优先给「玩过的」，其次按名字排
    return games.slice(0, limit);
  }
  return games.filter((game) => game.name.toLowerCase().includes(k)).slice(0, limit);
}

/**
 * 把库存排成人话（给工具返回用）；家庭组共享的标出来。
 * @param {OwnedGame[]} games
 * @returns {string}
 */
export function describeOwnedGames(games) {
  if (games.length === 0) return '（没有匹配的）';
  return games
    .map((game) => {
      const hours = game.playtimeMinutes > 0 ? ` · ${Math.round(game.playtimeMinutes / 60)}h` : '';
      const source = game.source === 'family' ? '（家庭组共享）' : '';
      return `- ${game.name}${hours}${source}`;
    })
    .join('\n');
}