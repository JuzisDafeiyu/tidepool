// @ts-check
/**
 * 我的世界：走路（第一批动作）——等价搬自旧栈 `src/minecraft/actions.ts` 的 goto / follow / stop
 *
 * 同一时刻只允许一个动作在跑（串行）：两个 `pathfinder.goto` 并行会互抢 goal，
 * 抛 `The goal was changed before it could be completed!`。
 */
import { setupPathfinder } from './pathfinder.js';
import { HOSTILE_RE } from './session.js';

/** 能烧东西的方块（营火不算：它不能放东西进去烧） */
const FURNACE_BLOCKS = ['furnace', 'blast_furnace', 'smoker'];

/** 记忆里的台子离多远还算「同一个基地」：64 格内已有同款就不再重复放 */
const STATION_REACH = 64;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}超过 ${Math.round(timeoutMs / 1_000)} 秒还没完，先停下了`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function where(position) {
  return `${position.x.toFixed(1)}, ${position.y.toFixed(1)}, ${position.z.toFixed(1)}`;
}

function duration(startedAt) {
  const seconds = Math.max(0, (Date.now() - startedAt) / 1_000);
  return `${seconds.toFixed(1)} 秒`;
}

/** 背包读数：按物品名聚合 */
function bagCounts(bot) {
  const counts = new Map();
  for (const item of bot.inventory.items()) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  }
  return counts;
}

function bagTotal(counts) {
  let total = 0;
  for (const count of counts.values()) total += count;
  return total;
}

function sameBag(a, b) {
  if (a.size !== b.size) return false;
  for (const [name, count] of a) {
    if (b.get(name) !== count) return false;
  }
  return true;
}

/** 两份背包读数的净变化：只列真正变了的物品 */
function diffBag(before, after) {
  const gained = [];
  const lost = [];
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const delta = (after.get(name) ?? 0) - (before.get(name) ?? 0);
    if (delta > 0) gained.push([name, delta]);
    if (delta < 0) lost.push([name, -delta]);
  }
  return { gained, lost };
}

/** 掉落物实体：1.21 的 type 是 'item'，老版是 object/Item */
function isDroppedItem(entity) {
  const type = entity.type ?? '';
  const name = entity.name ?? '';
  if (type === 'item' || name === 'item') return true;
  if (type !== 'object') return false;
  if (entity.displayName === 'Item' || entity.objectType === 'Item') return true;
  return !/boat|minecart|armor_stand|chest_boat/.test(name);
}

/**
 * 挖之前换上能收获这块方块的工具：方块挖得动 ≠ 有掉落。
 */
function equipHarvestTool(bot, block) {
  const tools = block.harvestTools;
  if (!tools || Object.keys(tools).length === 0) return;
  const held = bot.heldItem;
  if (held && tools[String(held.type)]) return;

  const usable = bot.inventory.items().find((item) => tools[String(item.type)]);
  if (!usable) {
    throw new Error(
      `手上没有能挖 ${block.name} 的镐：空手或镐不够档也能把方块挖掉，但什么都不掉（白挖）。` +
        '石头要木镐、铁 / 铜要石镐、钻石 / 金 / 红石要铁镐、黑曜石要钻石镐——先 mc_craft 一把。',
    );
  }
  return bot.equip(usable, 'hand');
}

export class McActions {
  /**
   * @param {{session:any, cfg:any, logger:any, loadPathfinder:()=>Promise<{pathfinder:any, Movements:any, goals:any, Vec3:any}>, notes?:any, world?:string}} options
   */
  constructor(options) {
    this.session = options.session;
    this.cfg = options.cfg;
    this.logger = options.logger;
    this.loadPathfinder = options.loadPathfinder;
    this.notes = options.notes ?? null;
    this.world = options.world ?? 'xi';
    this.serialTail = Promise.resolve();
    this.serialActive = null;
    /** @type {any} */
    this.mods = null;
  }

  /** 排队执行一次动作（只给外部入口用，内部不要再套） */
  serial(label, task) {
    const queuedAt = Date.now();
    const execute = () => {
      const waited = Date.now() - queuedAt;
      if (waited > 3_000 && this.serialActive) {
        this.logger?.info?.(`[MC] ${label} 排了 ${Math.round(waited / 1_000)} 秒才轮到（前一个动作 ${this.serialActive} 刚结束）`);
      }
      this.serialActive = label;
      return task().finally(() => {
        this.serialActive = null;
      });
    };
    const run = this.serialTail.then(execute, execute);
    this.serialTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  body(label) {
    const bot = this.session.body;
    if (!bot) throw new Error(`现在不在游戏里，${label}做不了`);
    return bot;
  }

  async ensurePathfinder(bot) {
    if (!this.mods) this.mods = await this.loadPathfinder();
    setupPathfinder(bot, this.mods, { logger: this.logger });
    return this.mods;
  }

  get gotoTimeoutMs() {
    return Math.max(5_000, Number(this.cfg.gotoTimeoutMs) || 15_000);
  }

  /**
   * 停掉寻路：超时 / 算不出路时残留的 goal 会干扰下一次。
   * 刻意不调 `pathfinder.stop()`（它只挂一个标记，会污染下一次 goto）。
   */
  haltPathfinder(bot) {
    try {
      bot.clearControlStates();
    } catch {
      /* 没在走 */
    }
    try {
      bot.pathfinder.setGoal(null);
    } catch {
      /* 还没装寻路 */
    }
  }

  /**
   * 走到某坐标。`dig = true` 表示目标是实心方块、要到它那一层去挖，不把终点抬到顶上。
   */
  async goto(x, y, z, range = 1, dig = false) {
    return this.serial('走路', () => this.gotoInner(x, y, z, range, dig));
  }

  async gotoInner(x, y, z, range, dig) {
    const bot = this.body('走路');
    const mods = await this.ensurePathfinder(bot);
    this.haltPathfinder(bot);
    const startedAt = Date.now();
    const safeRange = Math.max(0, Number(range) || 0);

    /*
     * y 语义容错：`mc_look` 报的是脚底坐标，调用方常给方块坐标，两者差 1 格。
     * 目标格是实心方块时，默认抬 1 格当作「站在它顶上」；要挖它（dig）或上面被堵着时不抬。
     */
    const atTarget = bot.blockAt(new mods.Vec3(x, y, z));
    const above = bot.blockAt(new mods.Vec3(x, y + 1, z));
    let lifted = false;
    if (atTarget && atTarget.boundingBox === 'block') {
      const aboveOpen = !above || above.boundingBox === 'empty';
      if (aboveOpen && !dig) {
        y += 1;
        lifted = true;
      } else if (!aboveOpen && safeRange === 0) {
        throw new Error(
          `目标 ${x}, ${y}, ${z} 是实心方块、上面也被堵着，站不进去——要挖它就 mc_mine，要靠近就把 range 放到 1 以上`,
        );
      }
    }

    const goal = new mods.goals.GoalNear(x, y, z, safeRange);

    try {
      await withTimeout(
        new Promise((resolve, reject) => {
          let stuck = 0;
          const onUpdate = (results) => {
            if (results?.status === 'timeout') {
              done(new Error('算不出路线（地形太复杂，或者目标在加载范围外）'));
            }
          };
          // 卡住检测：遇台阶反复「stuck → 重算」死循环，卡 3 次就认输
          const onReset = (reason) => {
            if (reason !== 'stuck') return;
            stuck += 1;
            if (stuck >= 3) done(new Error('走不动（被地形卡住，反复重算也过不去）'));
          };
          const done = (error) => {
            bot.removeListener('path_update', onUpdate);
            bot.removeListener('path_reset', onReset);
            if (error) reject(error);
            else resolve(undefined);
          };
          bot.on('path_update', onUpdate);
          bot.on('path_reset', onReset);
          void bot.pathfinder.goto(goal).then(
            () => done(),
            (error) => done(error instanceof Error ? error : new Error(String(error))),
          );
        }),
        this.gotoTimeoutMs,
        '走过去',
      );
    } catch (error) {
      this.haltPathfinder(bot);
      const feet = bot.blockAt(bot.entity.position.offset(0, 0, 0));
      const head = bot.blockAt(bot.entity.position.offset(0, 1, 0));
      if ((feet && feet.boundingBox === 'block') || (head && head.boundingBox === 'block')) {
        throw new Error('你被方块卡住了（脚 / 头的位置有实心方块，服务端不收你的移动）——先用 mc_mine 把身上的方块挖开，再重试');
      }
      const text = error instanceof Error ? error.message : String(error);
      if (/decide path|no path|goal was changed/i.test(text)) {
        throw new Error('找不到过去的路（被挡着、要垫方块，或者目标在半空/地底）');
      }
      throw error instanceof Error ? error : new Error(text);
    }

    // 到了没有得自己量：resolve 不代表走完（算不出路时 path 为空也算成功）
    const position = bot.entity.position;
    const left = Math.hypot(position.x - x, position.y - y, position.z - z);
    if (left > safeRange + 0.5) {
      throw new Error(`没走到：还差 ${left.toFixed(0)} 格，卡在 ${where(position)}（路被挡住 / 要垫方块 / 目标在半空）`);
    }
    const reach = `走到了 ${where(position)}（花了 ${duration(startedAt)}）`;
    if (lifted) {
      return `${reach}，站在 ${x}, ${y - 1}, ${z} 这块方块的顶上（它是实心方块，站不进去；要挖它用 mc_mine）`;
    }
    if (dig && position.y - y >= 1) {
      return `${reach}，但只到了 ${y} 那一层的上面（目标那格是实心方块，寻路走不进去）——要挖它就用 mc_mine，或者先 mc_goto 到旁边的空地`;
    }
    return reach;
  }

  /** 当前是不是创造模式（gameMode 可能是数字或字符串） */
  isCreative(bot) {
    const gm = bot.game?.gameMode;
    return gm === 1 || gm === 'creative';
  }

  /** 强制刷新背包：`_syncWindow` 发非法 stateId 的 no-op，服务端回全量 */
  async syncInventory(bot, timeoutMs = 800) {
    const sync = bot._syncWindow;
    if (typeof sync !== 'function') return false;
    try {
      const done = sync.call(bot, bot.inventory).then(
        () => true,
        () => false,
      );
      return await Promise.race([done, sleep(timeoutMs).then(() => false)]);
    } catch {
      return false;
    }
  }

  refreshBag(bot, timeoutMs = 500) {
    return this.syncInventory(bot, timeoutMs);
  }

  /**
   * 读一份可信背包：连续两次读到同一份才算数。
   * `ok=false` 不代表操作失败，只代表「没读到真值」。
   */
  async readBag(bot, opts = {}) {
    const deadline = Date.now() + (opts.timeoutMs ?? 3_000);
    const perTryMs = opts.perTryMs ?? 800;
    let last = null;
    for (;;) {
      const synced = await this.syncInventory(bot, perTryMs);
      const counts = bagCounts(bot);
      if (synced) {
        if (last && sameBag(last, counts)) return { ok: true, counts };
        last = counts;
      }
      if (Date.now() >= deadline) return { ok: false, counts };
      await sleep(opts.intervalMs ?? 120);
    }
  }

  /** 挖一个方块；「Digging aborted」停干净、等一拍、补挖一次 */
  async digWithRetry(bot, block) {
    try {
      await withTimeout(bot.dig(block, true), Number(this.cfg.taskMaxMs) || 30_000, '挖');
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!/aborted/i.test(text)) throw error instanceof Error ? error : new Error(text);
      this.haltPathfinder(bot);
      await sleep(300);
      await withTimeout(bot.dig(block, true), Number(this.cfg.taskMaxMs) || 30_000, '挖');
    }
  }

  /** 挖指定方块（默认 1，最多 16 个） */
  async mine(blockName, count = 1) {
    return this.serial('挖东西', async () => {
      const bot = this.body('挖东西');
      const mods = await this.ensurePathfinder(bot);
      this.haltPathfinder(bot);
      await this.refreshBag(bot);

      const wanted = Math.min(Math.max(1, Number(count) || 1), 16);
      const done = [];
      const failed = [];
      /** 挖失败过的坐标：换一块再试，别死磕 */
      const skipped = new Set();
      const blockKey = (position) => `${Math.round(position.x)},${Math.round(position.y)},${Math.round(position.z)}`;
      // 一次 abort 不等于整批失败；连着三次都挖不动才收手
      let strikes = 0;

      for (let index = 0; index < wanted; index += 1) {
        const name = String(blockName).trim();
        const points = bot.findBlocks({
          matching: (block) => !!block && (block.name === name || block.name.endsWith(`_${name}`)),
          maxDistance: 24,
          count: 16,
        });
        const target = points
          .map((point) => bot.blockAt(point))
          .filter((block) => !!block && !!block.position)
          // 别挖脚下 / 贴身的方块：挖掉会把自己埋进坑里，服务端之后会拒收移动包
          .filter((block) => block.position.distanceTo(bot.entity.position) > 1.5)
          .filter((block) => !skipped.has(blockKey(block.position)))
          .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];

        if (!target) {
          failed.push(`附近找不到 ${name}`);
          break;
        }

        try {
          if (!this.isCreative(bot)) await equipHarvestTool(bot, target);
          // 4 格内直接挖：手臂够得着就不必先走过去（被卡住时 goto 本身会失败）
          if (target.position.distanceTo(bot.entity.position) > 4) {
            await withTimeout(
              bot.pathfinder.goto(new mods.goals.GoalNear(target.position.x, target.position.y, target.position.z, 2)),
              this.gotoTimeoutMs,
              '走过去',
            );
            this.haltPathfinder(bot);
          }
          await this.digWithRetry(bot, target);
          // 挖完走到方块旁，让掉落物自动吸进背包
          if (target.position.distanceTo(bot.entity.position) > 1.5) {
            try {
              await withTimeout(
                bot.pathfinder.goto(new mods.goals.GoalNear(target.position.x, target.position.y, target.position.z, 1)),
                this.gotoTimeoutMs,
                '走过去捡掉落',
              );
            } catch {
              // 走不到就算了，掉落物留在地上
            }
            this.haltPathfinder(bot);
          }
          await sleep(400);
          done.push(`${target.name}@${where(target.position)}`);
          strikes = 0;
        } catch (error) {
          failed.push(error instanceof Error ? error.message : String(error));
          skipped.add(blockKey(target.position));
          strikes += 1;
          if (strikes >= 3) break;
        }
      }

      if (done.length === 0) {
        throw new Error(`一个都没挖到：${failed[0] ?? '附近没有可挖的目标'}`);
      }

      // 挖完就地捡掉落物
      let collected;
      try {
        collected = await this.collectInner(bot, Math.min(done.length + 2, 8));
      } catch (error) {
        collected = `捡掉落物时出了岔子（${error instanceof Error ? error.message : String(error)}），东西可能还在地上，用 mc_collect 再试`;
      }

      const tail = failed.length > 0 ? `；后面的没成：${failed.join('；')}` : '';
      await this.syncInventory(bot);
      return `挖到 ${done.length} 个：${done.join('、')}${tail}；${collected}`;
    });
  }

  /** 捡附近地上的东西 */
  async collect(limit = 4) {
    return this.serial('捡东西', async () => {
      const bot = this.body('捡东西');
      await this.ensurePathfinder(bot);
      this.haltPathfinder(bot);
      return this.collectInner(bot, limit);
    });
  }

  async collectInner(bot, limit = 4) {
    const mods = this.mods;
    const maxConsider = Math.min(Math.max(1, Number(limit) || 1), 8);
    // 刚挖完的掉落物要等服务端把 entity 推过来
    await sleep(600);

    const me = bot.entity.position;
    const candidates = Object.values(bot.entities ?? {})
      .filter((entity) => isDroppedItem(entity))
      .map((entity) => ({ entity, distance: entity.position.distanceTo(me) }))
      .filter((item) => item.distance <= 8)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, maxConsider);

    if (candidates.length === 0) {
      const far = Object.values(bot.entities ?? {})
        .filter((entity) => isDroppedItem(entity))
        .map((entity) => ({ entity, distance: entity.position.distanceTo(me) }))
        .sort((a, b) => a.distance - b.distance)[0];
      if (far) {
        return `附近 8 格内没有掉落物；最近的一个在 ${far.distance.toFixed(0)} 格外（太远先不捡，要捡就先用 mc_goto 走到附近）`;
      }
      return '附近地上没有能捡的东西';
    }

    const before = await this.readBag(bot, { timeoutMs: 1_500 });
    const nearest = candidates[0].entity;
    let gotoError = null;

    // 掉落物会自动吸附，不用「主动捡」；目标用方块坐标（floor）而不是浮点实体坐标
    if (nearest.position.distanceTo(me) > 1) {
      const tx = Math.floor(nearest.position.x);
      const ty = Math.floor(nearest.position.y);
      const tz = Math.floor(nearest.position.z);
      try {
        await withTimeout(
          bot.pathfinder.goto(new mods.goals.GoalNear(tx, ty, tz, 1)),
          this.gotoTimeoutMs,
          '走过去捡',
        );
      } catch (error) {
        gotoError = error instanceof Error ? error.message : String(error);
      }
      this.haltPathfinder(bot);
    }

    await sleep(400);
    let after = await this.readBag(bot, { timeoutMs: 3_000 });
    let verified = before.ok && after.ok;
    let gained = verified ? bagTotal(after.counts) - bagTotal(before.counts) : 0;

    /*
     * 捡东西「不同步」：服务端有时先回走动包、后回拾取包，第一次读背包还没涨。
     * 已经拿到可信读数但没涨，再等 600ms 重读一次；还不涨才算真没捡到。
     */
    if (verified && gained <= 0) {
      await sleep(600);
      const retry = await this.readBag(bot, { timeoutMs: 2_000 });
      if (retry.ok) {
        after = retry;
        gained = bagTotal(retry.counts) - bagTotal(before.counts);
        verified = true;
      }
    }

    const bag =
      bot.inventory
        .items()
        .slice(0, 8)
        .map((item) => `${item.name}x${item.count}`)
        .join('、') || '空';

    if (verified && gained > 0) return `捡了 ${gained} 个；背包现在有：${bag}`;
    if (!verified) {
      return (
        '没核对上：走过去了，但背包读数没拿到服务端的准确值' +
        '（1.21 的背包是延迟批量同步的，当场读是猜的），所以看不出捡到没捡到' +
        `${gotoError ? `（走路那边：${gotoError}）` : ''}——过一会儿 mc_status 再看一眼`
      );
    }
    return `没捡到${gotoError ? `（${gotoError}）` : ''}；背包现在有：${bag}`;
  }

  /** 吃东西回饥饿值 */
  async eat() {
    return this.serial('吃东西', async () => {
      const bot = this.body('吃东西');
      const food = typeof bot.food === 'number' ? bot.food : 20;
      if (food >= 20) return `现在不饿（饥饿 ${food}/20）`;

      await this.refreshBag(bot);
      const registry = bot.registry;
      const items = bot.inventory.items();
      const edible =
        items.find((item) => registry?.foodsByName?.[item.name] !== undefined) ??
        items.find((item) =>
          /bread|apple|carrot|potato|beef|porkchop|chicken|mutton|rabbit|salmon|cod|berry|melon|cookie|pie|stew|kelp/.test(
            item.name,
          ),
        );

      if (!edible) throw new Error('背包里没有能吃的东西');

      await bot.equip(edible, 'hand');
      await withTimeout(bot.consume(), 15_000, '吃');
      return `吃了一个 ${edible.name}，饥饿 ${bot.food}/20`;
    });
  }

  /** 换到手上 / 穿上身 */
  async equip(itemName) {
    return this.serial('换装备', async () => {
      const bot = this.body('换装备');
      await this.refreshBag(bot);
      const item = bot.inventory.items().find((entry) => entry.name === itemName);
      if (!item) throw new Error(`背包里没有 ${itemName}`);

      const slot = /helmet|_cap$|turtle_helmet/.test(itemName)
        ? 'head'
        : /chestplate|elytra/.test(itemName)
          ? 'torso'
          : /leggings/.test(itemName)
            ? 'legs'
            : /boots/.test(itemName)
              ? 'feet'
              : 'hand';

      await bot.equip(item, slot);
      return `${itemName} 换到${slot === 'hand' ? '手上' : `了${slot === 'head' ? '头盔' : slot === 'torso' ? '胸甲' : slot === 'legs' ? '护腿' : '靴子'}位`}`;
    });
  }

  /** 丢东西 */
  async drop(itemName, count = 1) {
    return this.serial('丢东西', async () => {
      const bot = this.body('丢东西');
      await this.refreshBag(bot);
      const item = bot.inventory.items().find((entry) => entry.name === itemName);
      if (!item) throw new Error(`背包里没有 ${itemName}`);
      const amount = Math.min(Math.max(1, Number(count) || 1), item.count);
      await bot.toss(item.type, null, amount);
      return `丢了 ${itemName} x${amount}`;
    });
  }

  /** 睡觉：天黑了才睡，附近 16 格找床 */
  async sleep() {
    return this.serial('睡觉', async () => {
      const bot = this.body('睡觉');
      const mods = await this.ensurePathfinder(bot);
      const time = bot.time?.timeOfDay ?? 0;
      if (time < 12_541) return '现在还没到睡觉的点（天没黑透），不用睡';

      const bed = bot.findBlock({
        matching: (block) => !!block && /_bed$/.test(block.name),
        maxDistance: 16,
      });
      if (!bed) throw new Error('附近 16 格内没有床（3 个羊毛 + 3 个木板能做一张）');
      if (bot.entity.position.distanceTo(bed.position) > 4) {
        await withTimeout(
          bot.pathfinder.goto(new mods.goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2)),
          this.gotoTimeoutMs,
          '走到床边',
        );
      }

      await withTimeout(bot.sleep(bed), 20_000, '睡觉');
      return '躺下了，等天亮';
    });
  }

  /** 右键用一个方块：按钮、拉杆、门、工作台、床、熔炉、箱子都走这里 */
  async use(x, y, z) {
    return this.serial('用东西', async () => {
      const bot = this.body('用东西');
      const mods = await this.ensurePathfinder(bot);
      const target = new mods.Vec3(x, y, z);
      const block = bot.blockAt(target);
      if (!block || block.name === 'air') throw new Error(`${x}, ${y}, ${z} 那里没有方块`);

      if (bot.entity.position.distanceTo(target) > 5) {
        await withTimeout(
          bot.pathfinder.goto(new mods.goals.GoalNear(x, y, z, 3)),
          this.gotoTimeoutMs,
          '走过去用',
        );
      }

      try {
        await bot.activateBlock(block);
      } catch (error) {
        throw new Error(`用不了（${error instanceof Error ? error.message : String(error)}）`);
      }
      return `用了 ${block.name}（${x}, ${y}, ${z}）`;
    });
  }

  /** 翻笔记找自己放过的台子：走过去确认还在；被拆了就把记录删掉 */
  async stationFromNote(bot, blocks, label) {
    if (!this.notes) return { block: null, hint: `没接笔记，${label}只能给坐标` };
    const note = await this.notes.load(this.world);
    const station = this.notes.nearestStation(note, blocks, bot.entity.position, STATION_REACH);
    if (!station) return { block: null, hint: `笔记里没有你放过的${label}（64 格内）` };

    const mods = await this.ensurePathfinder(bot);
    const block = bot.blockAt(new mods.Vec3(station.x, station.y, station.z));
    if (!block || !blocks.includes(block.name)) {
      this.notes.forgetStation(note, station);
      await this.notes.save(note);
      return {
        block: null,
        hint: `笔记里的${label}（${station.x}, ${station.y}, ${station.z}）已经不在了，记录删了`,
      };
    }
    return { block, hint: '' };
  }

  /** 打最近的怪（或指定名字的目标） */
  async attack(targetName) {
    return this.serial('打架', async () => {
      const bot = this.body('打架');
      const mods = await this.ensurePathfinder(bot);
      const candidates = Object.values(bot.entities ?? {})
        .filter((entity) => entity.id !== bot.entity?.id)
        // 敌对按名字认（HOSTILE_RE），不卡 type：卡 type 会把蜘蛛 / 僵尸全过滤掉
        .filter((entity) => (targetName ? entity.name === targetName : HOSTILE_RE.test(entity.name ?? '')))
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));

      const target = candidates[0];
      if (!target) return targetName ? `附近没有 ${targetName}` : '附近没有怪';

      // 有剑用剑、有斧用斧，都没有就空手（伤害低但不算错）
      const weapon = bot.inventory.items().find((item) => /_sword$|_axe$/.test(item.name));
      if (weapon) await bot.equip(weapon, 'hand');

      if (target.position.distanceTo(bot.entity.position) > 4) {
        try {
          await withTimeout(
            bot.pathfinder.goto(new mods.goals.GoalNear(target.position.x, target.position.y, target.position.z, 2)),
            this.gotoTimeoutMs,
            '走近目标',
          );
        } catch (error) {
          throw new Error(`没打成：走不过去（${error instanceof Error ? error.message : String(error)}）`);
        }
        // 停稳再打：残留的 goal 会推着她走，边走边挥只能打空
        this.haltPathfinder(bot);
      }

      try {
        // bot.attack 只发包、不自己转向；不先面向目标，服务端判「没朝它」，连续几下都不掉血
        await bot.lookAt(target.position.offset(0, Number(target.height) || 1.6, 0), true);
        bot.attack(target);
        await sleep(600);
      } catch (error) {
        throw new Error(`没打到（${error instanceof Error ? error.message : String(error)}）`);
      }
      const health = target.health;
      return `打了 ${target.name ?? '目标'}${typeof health === 'number' ? `（剩 ${health} 血）` : ''}`;
    });
  }

  /** 开箱子 / 木桶：查、取、放 */
  async chest(action, x, y, z, itemName, count = 1) {
    return this.serial('开箱子', async () => {
      const bot = this.body('开箱子');
      const mods = await this.ensurePathfinder(bot);
      const containerBlocks = ['chest', 'trapped_chest', 'barrel', 'shulker_box', 'ender_chest'];
      let coords;

      if (x !== undefined && x !== null && y !== undefined && y !== null && z !== undefined && z !== null) {
        coords = { x, y, z };
      } else {
        const found = await this.stationFromNote(bot, containerBlocks, '箱子');
        if (!found.block) {
          throw new Error(
            found.hint || '没给坐标，笔记里也没有你放过的箱子（64 格内）——给我 x / y / z，或者先 mc_place 放一个',
          );
        }
        coords = found.block.position;
      }

      // 绝对方块坐标，直接整数构造（绕 offset 会浮点错位）
      const target = new mods.Vec3(coords.x, coords.y, coords.z);
      const block = bot.blockAt(target);
      if (!block || !/chest|barrel|shulker_box/.test(block.name)) {
        throw new Error(`${where(target)} 不是箱子（${block?.name ?? '空气'}）`);
      }

      // 离远了 openContainer 打不开窗口
      if (bot.entity.position.distanceTo(target) > 2) {
        try {
          await withTimeout(
            bot.pathfinder.goto(new mods.goals.GoalNear(target.x, target.y, target.z, 2)),
            this.gotoTimeoutMs,
            '走到箱子旁',
          );
        } catch (error) {
          throw new Error(`没走到箱子旁：${error instanceof Error ? error.message : String(error)}`);
        }
        this.haltPathfinder(bot);
      }

      // 开箱前同步背包：下面要把箱子和背包两份清单一起找，读旧了会误报
      await this.refreshBag(bot);
      const container = await bot.openContainer(block);
      try {
        if (action === 'list') {
          const items = container.containerItems();
          if (items.length === 0) return '箱子里是空的';
          return `箱子里有：${items.map((entry) => `${entry.name}x${entry.count}`).join('、')}`;
        }

        if (!itemName) throw new Error('要从箱子里拿/放什么？给我物品名');
        const item = container
          .containerItems()
          .concat(bot.inventory.items())
          .find((entry) => entry.name === itemName);
        if (!item) throw new Error(`箱子和背包里都没有 ${itemName}`);

        const amount = Math.min(Math.max(1, Number(count) || 1), item.count);
        if (action === 'take') {
          await container.withdraw(item.type, null, amount);
          return `从箱子里拿了 ${itemName} x${amount}`;
        }
        await container.deposit(item.type, null, amount);
        return `往箱子里放了 ${itemName} x${amount}`;
      } finally {
        container.close();
      }
    });
  }

  /** 烧炼：矿石 → 锭，需要熔炉和燃料 */
  async smelt(itemName, count = 1) {
    return this.serial('烧东西', async () => {
      const bot = this.body('烧东西');

      // 刚挖出来的原矿可能还没同步，先刷新
      await this.refreshBag(bot);
      const input = bot.inventory
        .items()
        .find((item) => item.name === itemName || item.name.endsWith(`_${itemName}`));
      if (!input) throw new Error(`背包里没有 ${itemName}`);

      /*
       * 燃料优先级：先烧木头（木板 / 原木 / 木棍），煤和木炭留到最后。
       * 旧栈真机：她刚烧出一块木炭，下一次烧铜矿时「第一个命中的燃料」就是木炭，
       * 把唯一一块木炭当燃料烧了——木炭是她留着点火把的。
       */
      const cheapFuels = [/^[a-z_]+_planks$/, /^[a-z_]+_log$/, /^[a-z_]+_wood$/, /^stick$/];
      const expensiveFuels = ['coal', 'charcoal'];
      const carried = bot.inventory.items();
      const fuel =
        carried.find((item) => cheapFuels.some((pattern) => pattern.test(item.name))) ??
        carried.find((item) => expensiveFuels.includes(item.name));
      if (!fuel) throw new Error('没有燃料（木板 / 原木 / 木棍 / 煤 / 木炭都行）');

      let furnaceBlock = bot.findBlock({
        matching: (block) => !!block && /furnace$/.test(block.name),
        maxDistance: 8,
      });
      let furnaceHint = '附近 8 格内没有熔炉（8 个圆石做一个）';
      if (!furnaceBlock) {
        const found = await this.stationFromNote(bot, FURNACE_BLOCKS, '熔炉');
        if (found.block) furnaceBlock = found.block;
        if (found.hint) furnaceHint = found.hint;
      }
      if (!furnaceBlock) throw new Error(furnaceHint);

      const mods = await this.ensurePathfinder(bot);
      if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        await withTimeout(
          bot.pathfinder.goto(
            new mods.goals.GoalNear(furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 3),
          ),
          this.gotoTimeoutMs,
          '走到熔炉边',
        );
        this.haltPathfinder(bot);
      }

      const furnace = await bot.openFurnace(furnaceBlock);
      try {
        // 开炉先清空：上一炉的产物 / 输入残留在槽里，会被当成这一炉的
        const leftovers = [];
        for (let guard = 0; guard < 6; guard += 1) {
          const left = furnace.outputItem();
          if (!left) break;
          await furnace.takeOutput();
          leftovers.push(`输出槽剩的 ${left.name}x${left.count}`);
        }
        const stuck = furnace.inputItem();
        if (stuck) {
          await furnace.takeInput();
          leftovers.push(`输入槽里还有 ${stuck.name}x${stuck.count}`);
        }

        const amount = Math.min(Math.max(1, Number(count) || 1), input.count, 64);
        await furnace.putInput(input.type, null, amount);
        // 燃料按「能烧几个」放：煤 / 木炭一个顶 8 个，木板 / 原木 / 木棍一个顶 1.5 个（+1 兜底）
        const perFuel = expensiveFuels.includes(fuel.name) ? 8 : 1.5;
        const fuelUsed = Math.min(fuel.count, Math.max(1, Math.ceil(amount / perFuel) + 1));
        await furnace.putFuel(fuel.type, null, fuelUsed);

        // 等这一炉的产物凑够 amount 个再走；输出一非空就取会留下残渣
        const waitMs = Math.min(amount, 4) * 10_000 + 15_000;
        const deadline = Date.now() + waitMs;
        let producedName = null;
        let produced = 0;
        let emptyStreak = 0;

        while (produced < amount && Date.now() < deadline) {
          await sleep(500);
          const output = furnace.outputItem();
          if (!output) {
            // 输入槽空了、连续两秒也没新产物 = 这一炉烧完了
            if (!furnace.inputItem()) {
              emptyStreak += 1;
              if (emptyStreak >= 4) break;
            } else {
              emptyStreak = 0;
            }
            continue;
          }
          emptyStreak = 0;

          // 不是这一炉的产物（输入槽混进了别的东西）：取走、单独说明
          if (producedName && output.name !== producedName) {
            await furnace.takeOutput();
            leftovers.push(`炉里混进来 ${output.name}x${output.count}`);
            continue;
          }

          producedName = producedName ?? output.name;
          await furnace.takeOutput();
          produced += output.count;
        }

        const parts = [];
        if (produced > 0) {
          parts.push(
            `烧好了：${producedName ?? '东西'} x${produced}（放了 ${amount} 个 ${input.name}，用 ${fuel.name}x${fuelUsed} 当燃料）`,
          );
        } else {
          parts.push(`放进去了 ${amount} 个 ${input.name}，但这一炉没烧出东西（可能燃料不够，或者这个物品不能烧）`);
        }
        if (produced > 0 && produced < amount) {
          parts.push(`还有 ${amount - produced} 个没烧完，留在炉里了（下次开炉会先取出来）`);
        }
        if (leftovers.length > 0) parts.push(`开炉时先清出了：${leftovers.join('、')}`);
        return parts.join('；');
      } finally {
        furnace.close();
      }
    });
  }

  /** 批量盖东西：把 from~to 长方体用同一种方块填空位，一次最多 32 个 */
  async build(blockName, from, to) {
    return this.serial('盖东西', async () => {
      const bot = this.body('盖东西');
      const item = await this.ensureBlockInHand(blockName);

      const minX = Math.min(from.x, to.x);
      const maxX = Math.max(from.x, to.x);
      const minY = Math.min(from.y, to.y);
      const maxY = Math.max(from.y, to.y);
      const minZ = Math.min(from.z, to.z);
      const maxZ = Math.max(from.z, to.z);

      // 创造模式方块无限，上限只看单次 32；生存按这种方块的总存量封顶
      const totalCount = this.isCreative(bot)
        ? Number.POSITIVE_INFINITY
        : bot.inventory
            .items()
            .filter((entry) => entry.name === item.name)
            .reduce((sum, entry) => sum + entry.count, 0);
      const budget = Math.min(32, totalCount);
      let placed = 0;
      let skipped = 0;

      // 从低往高放：先铺地基再往上，塌不了
      for (let y = minY; y <= maxY && placed < budget; y += 1) {
        for (let x = minX; x <= maxX && placed < budget; x += 1) {
          for (let z = minZ; z <= maxZ && placed < budget; z += 1) {
            const ok = await this.placeAt(x, y, z);
            if (ok) placed += 1;
            else skipped += 1;
          }
        }
      }

      const tail = skipped > 0 ? `，${skipped} 个位置放不上（被占 / 没依托）` : '';
      return `盖了 ${placed} 个 ${blockName}（${minX},${minY},${minZ} ~ ${maxX},${maxY},${maxZ}）${tail}`;
    });
  }

  /** 种地：锄地 / 播种 / 收割 */
  async farm(action) {
    return this.serial('种地', async () => {
      const bot = this.body('种地');
      const mods = await this.ensurePathfinder(bot);
      const me = bot.entity.position;

      if (action === 'harvest') {
        const crops = ['wheat', 'carrots', 'potatoes', 'beetroots'];
        const points = bot.findBlocks({
          matching: (block) =>
            !!block && !!block.position && crops.includes(block.name) && block.position.distanceTo(me) < 16,
          maxDistance: 16,
          count: 8,
        });
        if (points.length === 0) return '附近没有能收的作物';
        let got = 0;
        for (const point of points) {
          const block = bot.blockAt(point);
          if (!block) continue;
          try {
            await withTimeout(
              bot.pathfinder.goto(new mods.goals.GoalNear(point.x, point.y, point.z, 2)),
              8_000,
              '走到作物边',
            );
            await withTimeout(bot.dig(block, true), 10_000, '收割');
            got += 1;
          } catch {
            /* 这一棵收不了，继续 */
          }
        }

        // 收割掉的作物会掉在地上，收完顺手捡进背包
        let collected = '';
        if (got > 0) {
          try {
            collected = await this.collectInner(bot, Math.min(got + 2, 8));
          } catch {
            collected = '作物掉在地上没捡全，用 mc_collect 补';
          }
        }
        return `收了 ${got} 棵作物${collected ? `；${collected}` : ''}`;
      }

      if (action === 'till') {
        // 刚做好的锄头可能还没进本地缓存，先同步再找
        await this.refreshBag(bot);
        const hoe = bot.inventory.items().find((item) => /_hoe$/.test(item.name));
        if (!hoe) throw new Error('背包里没有锄头（木锄也行，先做一把）');
        await bot.equip(hoe, 'hand');
        const points = bot.findBlocks({
          matching: (block) =>
            !!block &&
            !!block.position &&
            (block.name === 'grass_block' || block.name === 'dirt') &&
            block.position.distanceTo(me) < 8,
          maxDistance: 8,
          count: 6,
        });
        if (points.length === 0) return '附近没有能锄的地';
        let tilled = 0;
        for (const point of points) {
          const block = bot.blockAt(point);
          if (!block) continue;
          try {
            // 右键有效距离约 4.5 格，先走到跟前再锄，否则超距静默失败还照计数
            await withTimeout(
              bot.pathfinder.goto(new mods.goals.GoalNear(point.x, point.y, point.z, 3)),
              this.gotoTimeoutMs,
              '走到地边',
            );
            await bot.activateBlock(block);
            tilled += 1;
            await sleep(150);
          } catch {
            /* 跳过 */
          }
        }
        return `锄了 ${tilled} 块地`;
      }

      // plant
      await this.refreshBag(bot);
      const seeds = bot.inventory
        .items()
        .find((item) => /seeds$|^carrot$|^potato$|^beetroot_seeds$/.test(item.name));
      if (!seeds) throw new Error('背包里没有种子（小麦种子 / 胡萝卜 / 土豆都行）');
      const points = bot.findBlocks({
        matching: (block) => !!block && !!block.position && block.name === 'farmland' && block.position.distanceTo(me) < 8,
        maxDistance: 8,
        count: 6,
      });
      if (points.length === 0) return '附近没有耕地（先用 till 锄地）';
      await bot.equip(seeds, 'hand');
      let planted = 0;
      for (const point of points) {
        const block = bot.blockAt(point);
        if (!block) continue;
        try {
          await withTimeout(
            bot.pathfinder.goto(new mods.goals.GoalNear(point.x, point.y, point.z, 3)),
            this.gotoTimeoutMs,
            '走到地边',
          );
          await bot.activateBlock(block);
          planted += 1;
          await sleep(150);
        } catch {
          /* 跳过 */
        }
      }
      return `种了 ${planted} 处（${seeds.name}）`;
    });
  }

  /** 喂动物繁殖：手里拿着小麦 / 种子 / 胡萝卜点动物 */
  async feed(animal) {
    return this.serial('喂动物', async () => {
      const bot = this.body('喂动物');
      // 刚割下来的小麦可能还没同步，先刷新再找
      await this.refreshBag(bot);
      const food = bot.inventory
        .items()
        .find((item) => /wheat$|wheat_seeds|^carrot$|^potato$|^beetroot$/.test(item.name));
      if (!food) throw new Error('背包里没有能喂的东西（小麦 / 种子 / 胡萝卜 / 土豆）');

      const target = Object.values(bot.entities ?? {})
        .filter((entity) => entity.id !== bot.entity?.id)
        // EntityType 里没有 'animal'，只能按名字认
        .filter((entity) => /cow|pig|sheep|chicken|rabbit|horse|llama|cat|wolf/.test(entity.name ?? ''))
        .filter((entity) => (animal ? entity.name === animal : true))
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
      if (!target) return animal ? `附近没有 ${animal}` : '附近没有能喂的动物';

      await bot.equip(food, 'hand');
      try {
        await bot.activateEntity(target);
      } catch (error) {
        throw new Error(`喂不了（${error instanceof Error ? error.message : String(error)}）`);
      }
      return `喂了 ${target.name ?? '动物'}（${food.name}）`;
    });
  }

  /** 走到某坐标 2 格内（容器 / 村民通用） */
  async approach(x, y, z, label) {
    const bot = this.body(label);
    const mods = await this.ensurePathfinder(bot);
    if (bot.entity.position.distanceTo(new mods.Vec3(x, y, z)) <= 2) return;
    await withTimeout(
      bot.pathfinder.goto(new mods.goals.GoalNear(x, y, z, 2)),
      this.gotoTimeoutMs,
      `走到${label}旁`,
    );
    this.haltPathfinder(bot);
  }

  /** 钓鱼：抛竿等鱼上钩，最多 30 秒 */
  async fish() {
    return this.serial('钓鱼', async () => {
      const bot = this.body('钓鱼');
      // 刚做的鱼竿可能还没同步，先刷新再找
      await this.refreshBag(bot);
      const rod = bot.inventory.items().find((item) => item.name === 'fishing_rod');
      if (!rod) throw new Error('背包里没有鱼竿（3 根木棍 + 2 根线做一根）');
      await bot.equip(rod, 'hand');
      if (typeof bot.fish !== 'function') throw new Error('当前版本不支持钓鱼');
      try {
        await withTimeout(bot.fish(), 30_000, '钓鱼');
      } catch (error) {
        throw new Error(`没钓到（${error instanceof Error ? error.message : String(error)}）`);
      }
      await this.syncInventory(bot);
      return '钓到东西了，看背包';
    });
  }

  /** 村民交易：index -1 先看有哪些，否则做第 index 个 */
  async trade(index = -1, count = 1) {
    return this.serial('交易', async () => {
      const bot = this.body('交易');
      const mods = await this.ensurePathfinder(bot);
      const target = Object.values(bot.entities ?? {})
        .filter((entity) => entity.name === 'villager' || entity.name === 'wandering_trader')
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
      if (!target) throw new Error('附近没有村民（或流浪商人）');

      if (target.position.distanceTo(bot.entity.position) > 4) {
        await withTimeout(
          bot.pathfinder.goto(new mods.goals.GoalNear(target.position.x, target.position.y, target.position.z, 2)),
          this.gotoTimeoutMs,
          '走到村民旁',
        );
        this.haltPathfinder(bot);
      }

      const villager = await bot.openVillager(target);
      try {
        const trades = villager.trades ?? [];
        if (index < 0) {
          if (trades.length === 0) return '这个村民没有交易';
          const list = trades
            .map((trade, i) => {
              const input = trade.inputItem1?.name ?? '?';
              const input2 = trade.inputItem2?.name ? ` + ${trade.inputItem2.name}` : '';
              const output = trade.outputItem?.name ?? '?';
              return `#${i}: ${input}${input2} → ${output}${trade.disabled ? '（已用完）' : ''}`;
            })
            .join('；');
          return `村民的交易：${list}`;
        }
        if (!trades[index]) throw new Error(`这个村民只有 ${trades.length} 个交易，没有第 ${index} 个`);
        if (trades[index].disabled) throw new Error('这个交易已经用完了');
        await villager.trade(index, Math.max(1, Number(count) || 1));
        await this.syncInventory(bot);
        return `跟村民做了交易（第 ${index} 个，${count} 次）`;
      } finally {
        villager.close();
      }
    });
  }

  /** 打开一个工作台类方块看里面（砂轮 / 锻造台 / 切石机 / 制图台 / 织布机 / 酿造台） */
  async viewContainer(x, y, z) {
    return this.serial('看容器', async () => {
      const bot = this.body('看容器');
      const mods = await this.ensurePathfinder(bot);
      const block = bot.blockAt(new mods.Vec3(x, y, z));
      if (!block) throw new Error(`${x}, ${y}, ${z} 那里没有方块`);
      await this.approach(x, y, z, block.name);
      const container = await bot.openContainer(block);
      try {
        const items = container.containerItems();
        if (items.length === 0) return `${block.name} 里是空的`;
        return `${block.name} 里有：${items.map((item) => `${item.name}x${item.count}`).join('、')}`;
      } finally {
        container.close();
      }
    });
  }

  /** 铁砧：修复 / 合并装备、重命名 */
  async anvil(action, x, y, z, item1, item2, name) {
    return this.serial('用铁砧', async () => {
      const bot = this.body('用铁砧');
      const mods = await this.ensurePathfinder(bot);
      const block = bot.blockAt(new mods.Vec3(x, y, z));
      if (!block || !/anvil$/.test(block.name)) {
        throw new Error(`${x}, ${y}, ${z} 不是铁砧（${block?.name ?? '空气'}）`);
      }
      await this.approach(x, y, z, '铁砧');
      // 开砧台要从背包里挑装备，读旧缓存会误报「背包里没有」
      await this.refreshBag(bot);

      const anvil = await bot.openAnvil(block);
      try {
        if (action === 'rename') {
          if (!item1) throw new Error('重命名要给我物品名');
          const item = bot.inventory.items().find((entry) => entry.name === item1);
          if (!item) throw new Error(`背包里没有 ${item1}`);
          await anvil.rename(item, name ?? '');
          return `把 ${item1} 改名为「${name ?? ''}」了`;
        }
        if (!item1 || !item2) throw new Error('合并要给我两个物品名');
        const first = bot.inventory.items().find((entry) => entry.name === item1);
        const second = bot.inventory.items().find((entry) => entry.name === item2);
        if (!first || !second) throw new Error('背包里没有这两个物品');
        await anvil.combine(first, second, name);
        return `用铁砧把 ${item1} 和 ${item2} 合在一起了`;
      } finally {
        anvil.close();
      }
    });
  }

  /** 附魔台：给装备附魔 */
  async enchant(x, y, z, itemName, choice = 0) {
    return this.serial('附魔', async () => {
      const bot = this.body('附魔');
      const mods = await this.ensurePathfinder(bot);
      const block = bot.blockAt(new mods.Vec3(x, y, z));
      if (!block || block.name !== 'enchanting_table') {
        throw new Error(`${x}, ${y}, ${z} 不是附魔台（${block?.name ?? '空气'}）`);
      }
      await this.approach(x, y, z, '附魔台');
      // 附魔要按背包找装备和青金石，先同步
      await this.refreshBag(bot);

      const item = bot.inventory.items().find((entry) => entry.name === itemName);
      if (!item) throw new Error(`背包里没有 ${itemName}`);
      const lapis = bot.inventory.items().find((entry) => entry.name === 'lapis_lazuli');
      if (!lapis) throw new Error('背包里没有青金石（附魔要它）');

      const table = await bot.openEnchantmentTable(block);
      try {
        await table.putTargetItem(item);
        await table.putLapis(lapis);
        const level = table.enchantments?.[choice]?.level ?? -1;
        if (level < 0) throw new Error(`第 ${choice} 个附魔选项用不了（可能经验不够或没格子）`);
        await table.enchant(choice);
        await table.takeTargetItem();
        return `给 ${itemName} 附了魔（选项 ${choice}，等级 ${level}）`;
      } finally {
        table.close();
      }
    });
  }

  /** 手上拿着指定方块：有存货换上；创造模式塞一格；生存没有就报缺 */
  async ensureBlockInHand(blockName) {
    const bot = this.body('拿方块');
    const match = (entry) => entry.name === blockName || entry.name.endsWith(`_${blockName}`);
    let item = bot.inventory.items().find(match);
    if (item) {
      await bot.equip(item, 'hand');
      return item;
    }

    if (!this.isCreative(bot)) throw new Error(`背包里没有 ${blockName}`);

    const def = bot.registry?.itemsByName?.[blockName];
    if (!def) throw new Error(`没有叫 ${blockName} 的方块`);

    const mod = await import('prismarine-item');
    const Item = /** @type {any} */ (mod.default ?? mod);
    const Fresh = Item(bot.registry);
    const fresh = new Fresh(def.id, 1);

    if (!bot.creative) throw new Error('当前不支持创造模式物品栏');
    await bot.creative.setInventorySlot(0, fresh);

    item = bot.inventory.items().find(match);
    if (!item) throw new Error(`${blockName} 塞进快捷栏失败`);
    await bot.equip(item, 'hand');
    return item;
  }

  /**
   * 往指定坐标放一次方块。一次只调用一次 `placeBlock`，失败绝不换面重试：
   * `_genericPlace` 会真发 block_place 包，服务端一放就扣背包，挨个面放会吞好几个方块。
   */
  async placeAt(x, y, z) {
    const bot = this.body('放方块');
    const mods = this.mods;
    const target = new mods.Vec3(x, y, z);
    const isEmpty = (name) => !name || name === 'air' || name === 'water' || name === 'lava';

    // 目标位置必须是空气；blockAt 对刚挖空的格子有延迟，等一拍再确认（不消耗方块）
    let existing = bot.blockAt(target);
    if (!isEmpty(existing?.name)) {
      await sleep(300);
      existing = bot.blockAt(target);
      if (!isEmpty(existing?.name)) return false;
    }

    const faces = [
      [0, -1, 0],
      [0, 1, 0],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
    ];
    const findRef = () => {
      for (const [fx, fy, fz] of faces) {
        const block = bot.blockAt(target.offset(fx, fy, fz));
        if (block && !isEmpty(block.name)) return { block, face: new mods.Vec3(-fx, -fy, -fz) };
      }
      return null;
    };

    let ref = findRef();
    if (!ref) {
      await sleep(400);
      ref = findRef();
    }
    if (!ref) return false;

    try {
      await withTimeout(bot.placeBlock(ref.block, ref.face), 8_000, '放方块');
    } catch {
      // placeBlock 报失败，但可能其实已经放上了（blockUpdate 延迟）
      await sleep(300);
      if (isEmpty(bot.blockAt(target)?.name)) return false;
    }

    // 工作台 / 熔炉 / 箱子这类「以后还要回来用」的台子，放成功就把坐标记进笔记
    const placedName = bot.heldItem?.name;
    if (this.notes && placedName && this.notes.shouldRemember(placedName)) {
      try {
        const note = await this.notes.load(this.world);
        this.notes.rememberStation(note, placedName, { x, y, z });
        await this.notes.save(note);
      } catch (error) {
        this.logger?.warn?.(`[MC] 台子坐标没记上：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return true;
  }

  /** 放方块：站在附近，往指定坐标放一个手上的方块 */
  async place(blockName, x, y, z, force = false) {
    return this.serial('放方块', async () => {
      const bot = this.body('放方块');
      const mods = await this.ensurePathfinder(bot);

      /*
       * 已经有同一个台子就在旁边，就别再放一个。
       * 旧栈真机：她刚放完工作台，过一会儿又放一个，家里堆了好几个。
       * 64 格内都算“同一个基地”；不同基地 / 矿洞口各放一个不算重复。
       */
      if (this.notes && this.notes.shouldRemember(blockName) && !force) {
        try {
          const note = await this.notes.load(this.world);
          const near = this.notes.nearestStation(note, [blockName], bot.entity.position, STATION_REACH);
          if (near) {
            const existing = bot.blockAt(new mods.Vec3(near.x, near.y, near.z));
            if (existing && existing.name === blockName) {
              return `你 64 格内已经有一个${this.notes.label(blockName)}在 ${near.x}, ${near.y}, ${near.z}，不用再放；要用就走过去 / mc_use。真想再放一个就传 force=true。`;
            }
            this.notes.forgetStation(note, near);
            await this.notes.save(note);
          }
        } catch {
          // 笔记读坏不影响放方块
        }
      }

      const item = await this.ensureBlockInHand(blockName);

      // 放方块有效距离约 4.5 格：太远先走过去
      const target = new mods.Vec3(x, y, z);
      if (!bot.blockAt(target)) {
        throw new Error(`${x}, ${y}, ${z} 的区块还没加载（走远 / 刚传送）——先走近一点再看，别对着空数据放`);
      }
      if (bot.entity.position.distanceTo(target) > 4) {
        try {
          await withTimeout(bot.pathfinder.goto(new mods.goals.GoalNear(x, y, z, 3)), this.gotoTimeoutMs, '走到放方块的位置');
        } catch (error) {
          throw new Error(`没走到放方块的位置：${error instanceof Error ? error.message : String(error)}`);
        }
        this.haltPathfinder(bot);
      }

      const done = await this.placeAt(x, y, z);
      if (!done) throw new Error(`${x}, ${y}, ${z} 放不上去（位置被占 / 四周没有依托 / 太高够不着）`);
      await this.syncInventory(bot);
      return `放了 ${item.name} 在 ${x}, ${y}, ${z}`;
    });
  }

  /**
   * 就地放一个方块：不给她坐标，自己找脚边能放的那一格。
   *
   * 20261107 真机：她要插火把，连着三次报「放不上」——每次都是自己算的坐标不对
   * （先算到头顶那格、又算到 (96,105,-18)）。人都不会去算坐标，她也不该。
   * 这里按「脚边同层的前/后/左/右」逐个试，全放不上再把探测到的格子实际是什么
   * 说给她听，别只留一句「放不上去」。
   * @param {string} blockName
   * @param {boolean} [force]
   */
  async placeNear(blockName, force = false) {
    const bot = this.body('放方块');
    const mods = await this.ensurePathfinder(bot);
    const feet = bot.entity.position.floored();
    const candidates = [
      { x: feet.x + 1, y: feet.y, z: feet.z },
      { x: feet.x - 1, y: feet.y, z: feet.z },
      { x: feet.x, y: feet.y, z: feet.z + 1 },
      { x: feet.x, y: feet.y, z: feet.z - 1 },
      { x: feet.x, y: feet.y + 1, z: feet.z },
    ];

    await this.ensureBlockInHand(blockName);

    /** @type {string[]} */
    const tried = [];
    for (const spot of candidates) {
      const here = bot.blockAt(new mods.Vec3(spot.x, spot.y, spot.z));
      if (!here) continue; // 没加载，跳过
      if (here.boundingBox !== 'empty' && here.name !== 'air' && here.name !== 'cave_air') {
        tried.push(`${spot.x},${spot.y},${spot.z}=${here.name}`);
        continue;
      }
      const done = await this.placeAt(spot.x, spot.y, spot.z);
      if (done) {
        await this.syncInventory(bot);
        return `放了 ${blockName} 在 ${spot.x}, ${spot.y}, ${spot.z}（就在你脚边）`;
      }
      tried.push(`${spot.x},${spot.y},${spot.z}=空但没依托/够不着`);
    }
    throw new Error(
      `脚边这几格都放不上（${tried.join('；') || '附近没有空位'}）。想放远一点就给坐标：脚是 ${feet.x}, ${feet.y}, ${feet.z}，同层要放的那格 y 还是 ${feet.y}，别往上加。`,
    );
  }

  /** 背包里够不够这个配方：木板按“任意木板”算，别被具体树种卡住 */
  recipeAffordable(bot, recipe) {
    const itemsById = bot.registry?.items ?? {};
    for (const d of recipe.delta ?? []) {
      if (d.count >= 0) continue;
      const need = -d.count;
      const depName = itemsById[d.id]?.name ?? '';
      const owned = depName.endsWith('_planks')
        ? bot.inventory
            .items()
            .filter((it) => it.name.endsWith('_planks'))
            .reduce((sum, it) => sum + it.count, 0)
        : bot.inventory.count(d.id, d.metadata ?? null);
      if (owned < need) return false;
    }
    return true;
  }

  /**
  /** 合一个物品：不用工作台的 2×2 先试，不行再找工作台 */
  async craft(itemName, count = 1, retried = false) {
    return this.serial('合成', () => this.craftInner(itemName, count, retried));
  }

  async craftInner(itemName, count, retried) {
    const bot = this.body('合成');
    const mods = await this.ensurePathfinder(bot);
    const item = bot.registry?.itemsByName?.[itemName];
    if (!item) throw new Error(`没有叫 ${itemName} 的物品`);

    // recipesFor 按本地背包算「做不做得出来」，缓存旧一档就会误判
    await this.refreshBag(bot);
    const wanted = Math.min(Math.max(1, Number(count) || 1), 64);
    let table = bot.findBlock({
      matching: (block) => !!block && block.name === 'crafting_table',
      maxDistance: 8,
    });

    // 1. 不用工作台的 2×2 配方
    let recipe = bot.recipesFor(item.id, null, 1, null).find((entry) => this.recipeAffordable(bot, entry));
    let usingTable = null;
    // 一个 2×2 配方都没有 = 只能靠工作台
    const needsTable = bot.recipesAll(item.id, null, null).length === 0;
    let tableHint = '附近 8 格内没找到';

    // 2×2 做不了、只能靠台子：附近没有就翻笔记里自己放过的那个
    if (!recipe && !table && needsTable) {
      const found = await this.stationFromNote(bot, ['crafting_table'], '工作台');
      if (found.block) table = found.block;
      if (found.hint) tableHint = found.hint;
    }

    if (!recipe && table) {
      const withTable = bot.recipesFor(item.id, null, 1, table).find((entry) => this.recipeAffordable(bot, entry));
      if (withTable) {
        recipe = withTable;
        usingTable = table;
      }
    }

    if (recipe) {
      /*
       * 20261107 真机（橘子：四组云杉原木合木板，木头少了 64 块、木板还是 4 块）：
       * 一个大坑是**背包满**——产出来的木板没地方放，服务端直接丢在地上 / 直接丢，
       * 料照扣、本地背包看着没变，就长得像「合成吞物品」。合成前先算一遍空位。
       */
      const perCraft = Math.max(1, recipe.result?.count ?? 1);
      const stackSize = Math.max(1, item.stackSize ?? 64);
      const neededSlots = Math.ceil((perCraft * wanted) / stackSize);
      const freeSlots = (bot.inventory?.slots ?? []).filter((slot, index) => index >= 9 && !slot).length;
      if (freeSlots < neededSlots) {
        return `先别合：背包只剩 ${freeSlots} 个空格，这次要做出 ${perCraft * wanted} 个 ${itemName}（占 ${neededSlots} 格），装不下服务端会直接丢掉，看着就像白扣料。先用 mc_drop 扔掉不要的东西，或者一次少做点（count 调小），再来合。`;
      }

      // 用工作台时先走到台子旁：离远了 openContainer 打不开窗口
      if (usingTable && bot.entity.position.distanceTo(usingTable.position) > 2) {
        try {
          await withTimeout(
            bot.pathfinder.goto(
              new mods.goals.GoalNear(usingTable.position.x, usingTable.position.y, usingTable.position.z, 2),
            ),
            this.gotoTimeoutMs,
            '走到工作台旁',
          );
        } catch (error) {
          throw new Error(`没走到工作台旁：${error instanceof Error ? error.message : String(error)}`);
        }
        this.haltPathfinder(bot);
      }

      /*
       * 20261107 19:0x 真机（橘子：「用原木做 1 份木板」）：她报「合成了 spruce_planks x4
       * （背包现在共 8 个，用掉 spruce_logx52）」，可紧接着 mc_look 里木板还是 4 个、
       * 原木还是 3×64——**读数在飘**（1.21 背包批量同步），「用掉 52」是拿半同步的前后值算出来的假账。
       * 所以合成前必须先拿到「连续两次一致」的稳定读数，拿不到就别动手，也别报数字。
       */
      const before = await this.readBag(bot, { timeoutMs: 3_000 });
      if (!before.ok) {
        return '背包读数这会儿没定住（1.21 的背包是延迟批量同步的），先别合：过几秒再 mc_status 看一眼，读数稳了再来。';
      }
      /*
       * 20261117 真机（橘子：「只用原木做 1 份木板」）：她报「合成了 spruce_planks x4（用掉 spruce_logx52）」，
       * mc_look 里木板还是 4、原木 3×64 一块没少 —— 合成这件事本身没发生，但前后两读数相减却过了门槛。
       * 光靠「读数连续两次一致」判不出来（两次可能都是同一份错值），得把配方与两份读数原文留进日志，
       * 下一次真机直接看是谁在飘。
       */
      this.logger?.info?.(
        `[MC] 合成诊断 1/2 ${itemName}：wanted=${wanted} recipe=${recipe?.id ?? '?'} ` +
          `result=${recipe?.result?.name ?? '?'}x${recipe?.result?.count ?? '?'} table=${usingTable ? 'yes' : 'no'} ` +
          `before=${[...before.counts].map(([n, c]) => `${n}x${c}`).join('、') || '空'}`,
      );
      await withTimeout(bot.craft(recipe, wanted, usingTable ?? undefined), Number(this.cfg.taskMaxMs) || 30_000, '合成');

      /*
       * 合成完不能立刻读背包：bot.craft 的 Promise 往往在产出进背包那一下返回，
       * 服务端的新背包还没推回来。每拍走 readBag，任何一拍没拿到真值都不判死。
       */
      const expected = Math.max(1, (recipe.result?.count ?? 1) * wanted);
      const deadline = Date.now() + 3_000;
      const startCount = before.counts.get(itemName) ?? 0;
      let after = before.counts;
      let made = 0;
      let verified = false;
      for (;;) {
        const current = await this.readBag(bot, { timeoutMs: 1_200 });
        after = current.counts;
        made = (after.get(itemName) ?? 0) - startCount;
        verified = current.ok && before.ok;
        // 读数必须是「定住」的那一种，否则 made 是假的
        if (made >= expected && current.ok) break;
        if (Date.now() >= deadline) break;
        await sleep(120);
      }

      if (!(made >= expected && verified)) {
        if (!verified) {
          return '没核对上：合成跑下去了，但等了 3 秒还是没拿到服务端的准确背包读数（1.21 的背包是延迟批量同步的，当场读是猜的），所以既不能算成功也不能算失败。过一会儿 mc_status 看背包。';
        }

        /*
         * 配方跑完了却没成品：材料很可能卡在合成格里（mineflayer 拿成品失败时不会退料，
         * 本地还把格子标成空）。先把格子里的东西收回背包，再说清白扣了多少。
         */
        let recovered;
        if (usingTable) {
          const ok = await this.syncInventory(bot);
          recovered = {
            counts: bagCounts(bot),
            ok,
            hint: '这次用了工作台、窗口已经关了，格子里剩的材料只能靠服务端关窗时退回——mc_look 对一下材料有没有回来',
          };
        } else {
          let picked = 0;
          for (const slot of [1, 2, 3, 4]) {
            const slotItem = bot.inventory.slots?.[slot];
            if (!slotItem) continue;
            try {
              await withTimeout(bot.putAway(slot), 2_000, '收合成格');
              picked += slotItem.count;
            } catch {
              /* 这一格收不回来就继续下一格 */
            }
          }
          const ok = await this.syncInventory(bot);
          recovered = {
            counts: bagCounts(bot),
            ok,
            hint:
              picked > 0
                ? `合成格里压着的 ${picked} 个材料已经收回背包了`
                : '合成格看起来是空的（材料可能已经被服务端扣掉，或者卡在别处），mc_look 对一下材料',
          };
        }

        const lost = diffBag(before.counts, recovered.counts).lost;
        const cost = lost.filter(([name]) => name !== itemName);
        // 材料全收回来且读数可信 = 状态复位，可以再试一次（只一次）
        if (recovered.ok && cost.length === 0 && !retried) {
          return this.craftInner(itemName, count, true);
        }

        const costText = cost.length > 0 ? `这次白扣了 ${cost.map(([name, n]) => `${name}x${n}`).join('、')}` : '材料没少';
        // 留一行给下一次真机定位：要几份、结果配方是哪一条、用了工作台没有
        this.logger?.debug?.(
          `[MC] 合成失败 ${itemName}：wanted=${wanted} recipe=${recipe?.id ?? '?'} table=${usingTable ? 'yes' : 'no'} made=${made} ${costText}`,
        );
        return `没合出来：配方跑下去了，等了 3 秒背包里的 ${itemName} 也没增加（还是 ${after.get(itemName) ?? 0} 个）${retried ? '；已经重试过一次了' : ''}；${costText}。${recovered.hint}。**这已经是第二次白扣料了，别原地再试**——先用 mc_look 看原料还剩多少，然后改成一次只做 1 份（count=1）试探，做不出来就告诉我（我在 QQ 说一句就行），别一直扣。`;
      }

      const itemsById = bot.registry?.items ?? {};
      const needed = new Set();
      let anyPlanks = false;
      for (const d of recipe.delta ?? []) {
        if (d.count >= 0) continue;
        const depName = itemsById[d.id]?.name ?? '';
        if (!depName) continue;
        if (depName.endsWith('_planks')) anyPlanks = true;
        else needed.add(depName);
      }
      const recipeWants = (name) => needed.has(name) || (anyPlanks && name.endsWith('_planks'));

      /*
       * 报账前收一份「定住」的读数。
       * 注意：合成格里的余料在**客户端是看不见的**（20261117 真机：本地 slots 1~4 显示空，
       * 服务端却扣着那堆料，清格子那套手法完全没效果），只有窗口关掉 / 下线时才退回背包。
       * 所以这里不去「清格子」，只把「比配方该扣的还多出来的」单独说清楚，别让那几个数看着像丢钱。
       */
      const settled = await this.readBag(bot, { timeoutMs: 3_000 });
      const finalCounts = settled.ok ? settled.counts : after;
      const cost = diffBag(before.counts, finalCounts).lost.filter(([name]) => name !== itemName);
      this.logger?.info?.(
        `[MC] 合成诊断 2/2 ${itemName}：made=${made} verified=${verified} settled=${settled.ok} ` +
          `after=${[...finalCounts].map(([n, c]) => `${n}x${c}`).join('、') || '空'}`,
      );
      /*
       * 「用掉多少」只认配方该消耗的那部分：多出来的那些是压在合成格里没退回来的料，
       * 不是真丢了（20261117 真机：报「用掉 49 根原木」，下线重连一看全回来了）。
       */
      const expectUse = new Map();
      for (const d of recipe.delta ?? []) {
        if (d.count >= 0) continue;
        const depName = itemsById[d.id]?.name ?? '';
        if (!depName) continue;
        expectUse.set(depName, (expectUse.get(depName) ?? 0) + -d.count * wanted);
      }
      const usedReal = [];
      const stuckInGrid = [];
      for (const [name, n] of cost) {
        const expect = expectUse.get(name) ?? 0;
        if (n > expect) {
          if (expect > 0) usedReal.push([name, expect]);
          stuckInGrid.push([name, n - expect]);
        } else {
          usedReal.push([name, n]);
        }
      }

      const detail = [`背包现在共 ${finalCounts.get(itemName) ?? 0} 个`];
      if (wanted > 1) detail.push(`合成 ${wanted} 次`);
      if (usingTable) detail.push('用了工作台');
      if (usedReal.length > 0) detail.push(`用掉 ${usedReal.map(([name, n]) => `${name}x${n}`).join('、')}`);
      let text = `合成了 ${itemName} x${made}（${detail.join('，')}）`;

      if (stuckInGrid.length > 0) {
        text +=
          `；另外 ${stuckInGrid.map(([name, n]) => `${name}x${n}`).join('、')} 这会儿看着少了，` +
          '其实是还压在合成格里没退回来（不是真丢，过几秒 mc_look 再看，或者下次上线就回来了）';
      }

      const strange = cost.filter(([name]) => !recipeWants(name));
      if (strange.length > 0) {
        text +=
          `。注意：还少了 ${strange.map(([name, n]) => `${name}x${n}`).join('、')}，` +
          '这个配方里没有它——多半是走路垫方块 / 放方块扣的，不是合成的代价；背包对不上就 mc_status 再看一眼';
      }
      if (!settled.ok) {
        text += '。这次没拿到定住的背包读数，所以「用掉多少料」先不报——过几秒 mc_look 看一眼，材料多半已经退回来了';
      }
      return text;
    }

    // 3. 做不了：缺材料与要工作台分开说
    const all = bot.recipesAll(item.id, null, table ?? {});
    if (all.length === 0) throw new Error(`没有 ${itemName} 的配方`);

    const itemsById = bot.registry?.items ?? {};
    let bestMissing = '';
    let bestShort = Number.POSITIVE_INFINITY;
    for (const candidate of all) {
      const missing = [];
      let short = 0;
      for (const d of candidate.delta ?? []) {
        if (d.count >= 0) continue;
        const need = -d.count;
        const depName = itemsById[d.id]?.name ?? '';
        // 木板可互换：按「任意木板」总数算，别定死 cherry_planks
        const owned = depName.endsWith('_planks')
          ? bot.inventory
              .items()
              .filter((it) => it.name.endsWith('_planks'))
              .reduce((sum, it) => sum + it.count, 0)
          : bot.inventory.count(d.id, d.metadata ?? null);
        if (owned < need) {
          const gap = need - owned;
          short += gap;
          missing.push(`${depName.endsWith('_planks') ? '任意木板' : depName || `#${d.id}`} x${gap}`);
        }
      }
      if (short < bestShort) {
        bestShort = short;
        bestMissing = missing.join('、');
      }
    }

    const have = bot.inventory.items().map((inv) => `${inv.name}x${inv.count}`).join('、') || '空';
    if (needsTable && !table && bestShort > 0) {
      throw new Error(
        `材料不够做 ${itemName}：还缺 ${bestMissing}（你背包里：${have}）；而且这个（3×3 配方）需要工作台，${tableHint}`,
      );
    }
    if (needsTable && !table) {
      throw new Error(`做 ${itemName} 需要工作台，${tableHint}——先 mc_place 放一个工作台，或者 mc_goto 到有工作台的地方`);
    }
    if (bestShort > 0) throw new Error(`材料不够做 ${itemName}：还缺 ${bestMissing}（你背包里：${have}）`);
    throw new Error(`现在做不了 ${itemName}（配方在，但工作台 / 材料状态对不上）`);
  }

  /** 跟着某个人（持续跟随，不阻塞） */
  async follow(playerName, distance = 3) {
    return this.serial('跟随', async () => {
      const bot = this.body('跟随');
      const mods = await this.ensurePathfinder(bot);
      const player = bot.players[playerName];
      if (!player) throw new Error(`看不到 ${playerName}，可能不在线`);
      if (!player.entity) throw new Error(`看不到 ${playerName} 的位置（太远或在别的维度）`);

      bot.pathfinder.setGoal(new mods.goals.GoalFollow(player.entity, Math.max(1, Number(distance) || 3)), true);
      return `跟着 ${playerName} 了（保持 ${distance} 格左右）`;
    });
  }

  /**
   * 挖一条 1×2 的直线矿道（最多 24 格）。
   *
   * 旧版会跳过水和岩浆方块本身；这一版额外**不挖挨着水/岩浆的方块**：
   * 挖开隔墙会把水/岩浆放进来，人还在矿道里，比“少挖一格”危险得多。
   * 危险格只计数、不硬挖；挖不动/没镐也如实记下。
   */
  async branchMine(length = 12, direction) {
    return this.serial('挖矿道', async () => {
      const bot = this.body('挖矿道');
      const mods = await this.ensurePathfinder(bot);

      if (!this.isCreative(bot)) {
        await this.refreshBag(bot);
        const pickaxe = bot.inventory.items().find((item) => /_pickaxe$/.test(item.name));
        if (!pickaxe) throw new Error('没有镐子，空手挖太慢——先 mc_craft 一把木镐');
        await bot.equip(pickaxe, 'hand');
      }

      const dirs = {
        north: { dx: 0, dz: -1 },
        south: { dx: 0, dz: 1 },
        east: { dx: 1, dz: 0 },
        west: { dx: -1, dz: 0 },
      };
      let dir = direction ? dirs[direction] : undefined;
      if (!dir) {
        const dx = -Math.sin(bot.entity.yaw ?? 0);
        const dz = -Math.cos(bot.entity.yaw ?? 0);
        dir = Math.abs(dx) > Math.abs(dz)
          ? { dx: Math.sign(dx) || 1, dz: 0 }
          : { dx: 0, dz: Math.sign(dz) || 1 };
      }

      const wanted = Math.min(Math.max(1, Number(length) || 12), 24);
      const start = bot.entity.position;
      let dug = 0;
      let blocked = '';
      let hazards = 0;

      const isLiquid = (name) => /water|lava/.test(String(name ?? ''));

      for (let i = 1; i <= wanted; i += 1) {
        if ((i - 1) % 4 === 0) {
          try {
            await withTimeout(
              bot.pathfinder.goto(
                new mods.goals.GoalNear(start.x + dir.dx * i, start.y, start.z + dir.dz * i, 3),
              ),
              8_000,
              '走到矿道里',
            );
          } catch (error) {
            blocked = blocked || `没走到第 ${i} 格：${error instanceof Error ? error.message : String(error)}`;
            break;
          }
        }

        for (const dy of [0, 1]) {
          const point = start.offset(dir.dx * i, dy, dir.dz * i);
          const block = bot.blockAt(point);
          if (!block || block.name === 'air') continue;
          if (isLiquid(block.name)) {
            hazards += 1;
            blocked = blocked || `第 ${i} 格是${block.name}`;
            continue;
          }
          // 六面挨着水/岩浆就不挖：挖开隔墙等于把它们放进矿道
          let nearLiquid = false;
          for (const [ox, oy, oz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
            if (isLiquid(bot.blockAt(point.offset(ox, oy, oz))?.name)) {
              nearLiquid = true;
              break;
            }
          }
          if (nearLiquid) {
            hazards += 1;
            blocked = blocked || `第 ${i} 格旁边是水/岩浆`;
            continue;
          }
          if (block.diggable === false) {
            blocked = blocked || `第 ${i} 格挖不动（${block.name}）`;
            continue;
          }

          if (!this.isCreative(bot)) {
            try {
              await equipHarvestTool(bot, block);
            } catch (error) {
              blocked = blocked || (error instanceof Error ? error.message : String(error));
              continue;
            }
          }
          try {
            await withTimeout(bot.dig(block, true), 15_000, '挖矿道');
            dug += 1;
          } catch {
            /* 这一格挖不动（黑曜石之类），继续往前；原因已经不需要重复报 */
          }
        }
      }

      let collected = '';
      if (dug > 0) {
        try {
          collected = await this.collectInner(bot, Math.min(dug + 2, 8));
        } catch {
          collected = '掉落物还散在矿道里，用 mc_collect 补捡';
        }
      }

      const tail = blocked ? `；有些没动：${blocked}` : '';
      const hazardText = hazards > 0 ? `；避开 ${hazards} 处水/岩浆` : '';
      return `挖了一条 ${wanted} 格的矿道，共挖了 ${dug} 个方块${hazardText}${tail}${collected ? `；${collected}` : ''}`;
    });
  }

  /** 停手：走路、跟随、挖掘全部停下 */
  async stop() {
    return this.serial('停手', async () => {
      const bot = this.body('停手');
      this.haltPathfinder(bot);
      try {
        bot.stopDigging?.();
      } catch {
        /* 没在挖 */
      }
      return '停下了';
    });
  }
}
