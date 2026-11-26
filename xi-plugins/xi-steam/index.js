// @ts-check
/**
 * xi-steam —— 查橘子 Steam 库里有哪些游戏（等价搬自旧栈 `src/steam/`）。
 *
 * 只做一件事：想玩 / 想买之前先查库里有没有；库里已有的别重复买——那是「已有资产」。
 *
 * 迁移取舍（逐条对照旧栈）：
 *   - 工具名、描述、参数（`keyword` / `refresh`）、返回文案**逐字保留**；
 *   - 配置键与旧 `.env` 同名（`STEAM_ENABLED` / `STEAM_API_KEY` / `STEAM_ID64` /
 *     `STEAM_FAMILY_IDS` / `STEAM_STEAMAPPS_DIR`），读不到时回退旧键；
 *   - 旧栈「没 key / 没 id 就不注册工具」照搬：装了也不让她调一个必然失败的工具；
 *   - 旧栈 `OWNER_ONLY_TOOLS` + `SENSITIVE_PREFIX`（群里 / 陌生人不可用）在这里落成一道门，
 *     口径与 `xi-video` 一致（群里给人话，不报错）。
 *
 * 不做：购买、启动游戏、卸载、改 Steam 设置。只读。
 */
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { describeOwnedGames, fetchOwnedGamesDetailed, searchOwnedGames } from './lib/library.js';
import { steamToolDenial } from './lib/gate.js';

export { steamToolDenial };

export const name = 'xi-steam';

export const Config = z.object({
  enabled: z
    .boolean()
    .default(process.env.STEAM_ENABLED !== 'false')
    .description('Steam 库存查询总开关（没配 API key / Steam ID 时会自动不注册工具）'),
  apiKey: z
    .string()
    .default(process.env.STEAM_API_KEY ?? '')
    .description('Steam Web API key（https://steamcommunity.com/dev/apikey 申请）'),
  steamId64: z
    .string()
    .default(process.env.STEAM_ID64 ?? '')
    .description('橘子自己的 64 位 Steam ID（个人主页链接 profiles/<这一串>/）'),
  familyIds: z
    .string()
    .default(process.env.STEAM_FAMILY_IDS ?? '')
    .description('家庭组成员的 steamid64，逗号分隔（查他们能拿到共享游戏）'),
  steamappsDir: z
    .string()
    .default(process.env.STEAM_STEAMAPPS_DIR || 'E:\\steam\\steamapps')
    .description('Steam 库目录（读 appmanifest，识别已下载 / 家庭组共享的游戏）'),
  cacheFile: z
    .string()
    .default('data/steam/library.json')
    .description('库存缓存文件（不每次实时查；他说买了新游戏时用 refresh 重拉）'),
});

export const inject = ['tools', 'xiCore'];

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-steam] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-steam] ${t}`),
    debug: () => {},
  };

  const cfg = {
    enabled: true,
    apiKey: '',
    steamId64: '',
    familyIds: '',
    steamappsDir: 'E:\\steam\\steamapps',
    cacheFile: 'data/steam/library.json',
    ...(config ?? {}),
  };

  // 旧栈同款：没 key / 没 id 就等于这个能力没开——不注册真工具
  const apiKey = String(cfg.apiKey ?? '').trim();
  const steamId64 = String(cfg.steamId64 ?? '').trim();

  // 总开关关着：这个能力不要，一个都不挂
  if (cfg.enabled === false) {
    log.info('Steam 库存总开关关着（STEAM_ENABLED=false）——不注册工具');
    return;
  }

  /*
   * 开关开着、但没配 key：**仍然注册一个 steam_library**，只是它如实说「还没接上」。
   * 橘子 20261106 裁决 D1：人格文案里写着「想玩先查库有没有」，
   * 这时让她翻遍工具表找不到，比给一句人话更糟。
   */
  if (!apiKey || !steamId64) {
    try {
      ctx.tools.register({
        name: 'steam_library',
        description:
          '查橘子 Steam 库里有没有某个游戏（这会儿还没接上 Steam，会如实告诉你查不了）。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '游戏名；不填就是看整库' },
            refresh: { type: 'boolean', description: '重新拉一次库存' },
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute() {
          return 'Steam 库这会儿还没接上——他还没配 Steam 的 key，我查不了。别照着印象说「库里有 / 没有」，直接问他要不要买吧。';
        },
      });
      log.info('Steam 库存：没配 key，注册了一个会说实话的 steam_library（D1 裁决）');
    } catch (error) {
      log.warn(`steam_library 占位注册失败：${String(error)}`);
    }
    return;
  }

  const ownerQq = Number(core?.ownerQq ?? 0) || 0;
  const cacheFile = path.isAbsolute(String(cfg.cacheFile))
    ? String(cfg.cacheFile)
    : // 旧栈缓存是相对仓库根的 `data/steam/library.json`；这里跟 repoRoot 对齐，不跟进程 cwd
      path.resolve(String(core?.paths?.repoRoot ?? process.cwd()), String(cfg.cacheFile));
  const familyIds = String(cfg.familyIds ?? '')
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);

  /** @type {null | (() => void)} */
  let disposeGuard = null;
  try {
    disposeGuard = ctx.tools.guard(
      (/** @type {any} */ exec) => {
        if (String(exec?.name ?? '') !== 'steam_library') return undefined;
        const sessionId = exec?.agent?.session?.id ?? '';
        const scope = (ctx.get?.('xiMemory', false))?.scopeOfSession?.(sessionId) ?? '';
        const reason = steamToolDenial(sessionId, { ownerQq, scope });
        if (reason) {
          log.debug(`拒了 steam_library（会话 ${String(sessionId)}）：${reason}`);
          return reason;
        }
        return undefined;
      },
    );
  } catch (error) {
    log.warn(`Steam 工具权限门注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof disposeGuard === 'function') disposeGuard();
    } catch {
      /* 忽略 */
    }
  });

  /** @type {null | (() => void)} */
  let disposeTool = null;
  try {
    disposeTool = ctx.tools.register({
      name: 'steam_library',
      description:
        '查橘子 Steam 库里有没有某款游戏（想玩 / 想买之前先查，库里已有的就别重复买）。不填关键词就列出他玩得最多的几款。他说「买了新游戏」时，带 refresh=true 重新拉一次库存。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', maxLength: 80, description: '游戏名关键词，比如「黑神话」「星露谷」' },
          refresh: {
            type: 'boolean',
            description: '橘子刚说买了新游戏时填 true，强制重新查一次库存（平时不用填，走缓存）',
          },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
      },
      async execute(/** @type {any} */ args) {
        const keyword = String(args?.keyword ?? '');
        const refresh = args?.refresh === true;

        const detail = await fetchOwnedGamesDetailed({
          apiKey,
          steamId64,
          familyIds,
          steamappsDir: String(cfg.steamappsDir ?? ''),
          cacheFile,
          refresh,
          logger: log,
        });

        const games = detail.games;
        // 20261105（X2）：没拿全就别报一个像总数一样的数字，如实说只查到多少
        const partial = detail.complete === false ? `（这次只查到 ${games.length} 款，可能没拿全）` : '';

        if (!games) {
          return (
            'Steam 库存这会儿查不到（可能网络 / 隐私没公开 / 接口变了）。' +
            '想玩什么先问他，或者待会儿再试。'
          );
        }

        const found = searchOwnedGames(games, keyword, 10);
        if (found.length === 0) {
          return `橘子的 Steam 库里（共 ${games.length} 款）${partial}没搜到「${keyword}」。`;
        }
        return (
          `橘子的 Steam 库里（共 ${games.length} 款）${partial}有这些：\n${describeOwnedGames(found)}\n` +
          '（库里已有的别买，直接玩。）'
        );
      },
    });
  } catch (error) {
    log.warn(`steam_library 注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof disposeTool === 'function') disposeTool();
    } catch {
      /* 忽略 */
    }
  });

  log.info(`Steam 库存已就绪：steam_library（缓存 ${cacheFile}）`);
}
