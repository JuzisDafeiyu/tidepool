// @ts-check
/**
 * 我的世界：世界管理工具（4 个）——等价搬自旧栈 `src/minecraft/tools.ts` 的世界部分
 *
 * `mc_world_list` 只读；create / switch / reset 会停服重启（她会被下线）。
 * 这一批还没有 bot 会话，所以不会先 `disconnect`；会话批次接上后再补。
 */

import { formatSnapshot } from './session.js';
import { isPlayStopped } from 'xi-play-stop';
import { leaveSafely } from './safe-leave.js';
import { runSteps, STEP_ACTIONS } from './batch.js';

/**
 * @param {{worlds:any, server:any, session?:any, actions?:any, notes?:any, world?:string, logger:any, turns?:any, ownerQq?:number|null,
 *   stopFile?:string, cfg?:any,
 *   register:(def:any)=>()=>void, onJoined?:()=>void}} options
 */
export function createMcWorldTools(options) {
  const { worlds, server, session, actions, notes, world, logger } = options;
  const turns = options.turns;
  const ownerQq = Number(options.ownerQq ?? 0) || 0;
  const disposers = [];

  const output = {
    schema: { type: 'string' },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
  };

  function gate() {
    const turn = turns?.get?.() ?? null;
    /*
     * 没人在跟她说话（她自己待着 / 定时那一轮）也放行 —— 20261117 橘子：
     * 「你想干啥干啥」。以前这里直接拒，等于她想自己去挖个矿都要先等他说一句。
     */
    if (!turn) return null;

    /* 他喊过「别玩了」就立刻停（共用件 xi-play-stop）：他的消息是排队进来的，
     * 不查这个标记的话，这一轮剩下的几步还会照打。 */
    if (isPlayStopped(options?.stopFile ?? options?.cfg?.stopFile)) return '他刚说别玩了，这就停。要接着玩他说一声。';

    if (turn.isGroup) return '游戏只在我和他的私聊里玩，群里我不上号。';
    /*
     * 20261117 橘子：「你自己动吧，怎么什么事情都要我允许……你想干啥干啥」。
     * 原先只有「他本人说话那一轮」放行，她自己待着那轮（`speakerQq = 0`）会被拒，
     * 想验个东西都得先等他说一句。改成：**她自己那一轮也放行**，
     * 只有「别人（群友 / 陌生人）在跟她说话」才拒。
     */
    const speaker = Number(turn.speakerQq ?? 0) || 0;
    if (speaker !== 0 && (!(ownerQq > 0) || speaker !== ownerQq)) return '这个只有他能用。';
    return null;
  }

  function message(error) {
    return error instanceof Error ? error.message : String(error);
  }

  const tool = (/** @type {any} */ def) => {
    disposers.push(options.register({ ...def, output, timeoutMs: 180_000 }));
  };

  const safeName = (/** @type {any} */ value) =>
    String(value ?? '')
      .trim()
      .replace(/[^\w.-]+/g, '_') || 'world';

  tool({
    name: 'mc_world_list',
    description: '看看有哪些世界（按最后玩的时间排序）。只读，不动服务器。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      return worlds.describe(await worlds.list());
    },
  });

  tool({
    name: 'mc_world_create',
    description:
      '开一个新世界（旧的保留在原目录，不删）。可选生存模式（survival，正常玩）或创造模式（creative，能飞、无限方块、不掉血、不用挖矿合成）。会优雅停服再重启（她会被下线），完成后她自己 mc_join 进去。决定权在她，动手的是服务端托管。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 40, description: '世界名（英文 / 数字 / 下划线）' },
        mode: { type: 'string', enum: ['survival', 'creative'], description: '游戏模式，默认 survival' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      try {
        const result = await server.createWorld(safeName(value?.name), value?.mode ?? 'survival');
        return `${result}。想进去就再 mc_join。`;
      } catch (error) {
        logger?.warn?.(`[MC] 开世界失败：${message(error)}`);
        return `没成：${message(error)}`;
      }
    },
  });

  tool({
    name: 'mc_world_switch',
    description: '切到某个已存在的世界（会优雅停服再重启，她会被下线）。想进去就再 mc_join。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', minLength: 1, maxLength: 40, description: '世界名' } },
      required: ['name'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      try {
        const result = await server.switchWorld(safeName(value?.name));
        return `${result}。想进去就再 mc_join。`;
      } catch (error) {
        return `没成：${message(error)}`;
      }
    },
  });

  tool({
    name: 'mc_world_reset',
    description: '重置一个世界：旧档先备份成 <世界>.bak-时间，再用同名重新生成。会停服重启。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', minLength: 1, maxLength: 40, description: '世界名' } },
      required: ['name'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      try {
        const result = await server.resetWorld(safeName(value?.name));
        return `${result}。想进去就再 mc_join。`;
      } catch (error) {
        return `没成：${message(error)}`;
      }
    },
  });

  /* ── 连接 / 看 / 短状态 / 下线 ───────────────────────── */
  if (session) {
    tool({
      name: 'mc_join',
      description:
        '进 Minecraft 服务器（默认连配置里那个）。成功后会告诉我坐标、血量、背包、附近有什么。已经在游戏里时只回报当前状态。',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', maxLength: 120, description: '服务器地址，不填用配置里的' },
          port: { type: 'integer', minimum: 1, maximum: 65535, description: '端口，不填用配置里的' },
          username: { type: 'string', maxLength: 16, description: '游戏内 ID，不填用配置里的' },
          version: { type: 'string', maxLength: 20, description: '协议版本，不填由连接库探测' },
        },
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        try {
          const overrides = {
            ...(value?.host ? { host: String(value.host) } : {}),
            ...(value?.port ? { port: Number(value.port) } : {}),
            ...(value?.username ? { username: String(value.username) } : {}),
            ...(value?.version ? { version: String(value.version) } : {}),
          };
          await session.connect(overrides);
          options.onJoined?.();
          return `进游戏了。\n${formatSnapshot(session.snapshot())}`;
        } catch (error) {
          return `没进去：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_look',
      description:
        '看自己在游戏里现在什么情况：坐标、维度、白天黑夜、血量饥饿、背包、附近的人和生物、周围有什么方块、刚才发生了什么（被打、谁说话了、谁进出）。不在游戏里会直接说不在。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const denied = gate();
        if (denied) return denied;
        let text = formatSnapshot(session.snapshot());
        if (notes) {
          try {
            const brief = notes.brief(await notes.load(world));
            if (brief) text += `\n\n--- 我自己的笔记 ---\n${brief}`;
          } catch {
            // 笔记坏了不影响看世界
          }
        }
        return text;
      },
    });

    tool({
      name: 'mc_status',
      description: '只看一句连接状态（在不在游戏里、在哪个维度、坐标、血量）。想知道更多用 mc_look。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const denied = gate();
        if (denied) return denied;
        const snapshot = session.snapshot();
        if (!snapshot.connected) return '我现在不在游戏里。';
        const where = snapshot.position
          ? `${snapshot.position.x.toFixed(1)}, ${snapshot.position.y.toFixed(1)}, ${snapshot.position.z.toFixed(1)}`
          : '?';
        return `在游戏里：${snapshot.version} ${snapshot.dimension}，坐标 ${where}，血量 ${snapshot.health ?? '?'}`;
      },
    });

    tool({
      name: 'mc_leave',
      description:
        '从游戏里下线。下线前会先回「家」（如果记过 home），走到家才退——下次上线就在安全的地方；走不回去就原地退，并记下停在哪。下线后不会自动重连。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我本来就不在游戏里。';
        try {
          return await leaveSafely({ session, actions, notes, world, reason: 'leave', logger });
        } catch (error) {
          return `下线时出了点问题：${message(error)}`;
        }
      },
    });
  }

  /* ── 走路 / 跟随 / 停手 ─────────────────────────────── */
  if (actions) {
    tool({
      name: 'mc_goto',
      description:
        '走到游戏里某个坐标（自动寻路；路上挡着的方块会被拆掉、需要时自己垫方块）。走不到会如实说卡在哪，不要重复硬试。目标格是实心方块时，默认算「站到它顶上」，返回里会讲明我站在哪块方块的上面。',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer', minimum: -30000000, maximum: 30000000, description: '目标 x' },
          y: { type: 'integer', minimum: -64, maximum: 320, description: '目标 y' },
          z: { type: 'integer', minimum: -30000000, maximum: 30000000, description: '目标 z' },
          range: { type: 'number', minimum: 0, maximum: 16, description: '到多近算到，默认 1 格' },
          dig: { type: 'boolean', description: '目标是实心方块、要到它那一层去挖时传 true' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.goto(value.x, value.y, value.z, value.range ?? 1, value.dig ?? false);
        } catch (error) {
          return `没走到：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_mine',
      description:
        '挖指定名字的方块（默认 1 个，最多 16 个）。会先找最近的、站在 1.5 格外的目标，走过去、换对工具、挖掉，再走到掉落物旁让它自动吸进背包。空手 / 镐不够档也能挖掉方块，但什么都不掉——生存模式会先检查镐。',
      parameters: {
        type: 'object',
        properties: {
          block: { type: 'string', minLength: 1, maxLength: 60, description: '方块名，比如 stone / oak_log / iron_ore' },
          count: { type: 'integer', minimum: 1, maximum: 16, description: '最多挖几个，默认 1' },
        },
        required: ['block'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.mine(String(value.block), value.count ?? 1);
        } catch (error) {
          return `没挖成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_branch_mine',
      description:
        '挖一条 1×2 的直线矿道（生存模式要镐子，创造模式不用；最多 24 格）。站在想挖的层（比如 y=-59）再用；朝哪边挖不填就按她面朝的方向。水和岩浆不挖，**挨着水/岩浆的方块也不挖**——宁可少挖一格，也不把水/岩浆放进矿道；挖不动 / 没镐会如实说。',
      parameters: {
        type: 'object',
        properties: {
          length: { type: 'integer', minimum: 1, maximum: 24, description: '挖多长，默认 12 格' },
          direction: {
            type: 'string',
            enum: ['north', 'south', 'east', 'west'],
            description: '朝哪边挖；不填就朝她当前面朝的方向',
          },
        },
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.branchMine(value.length ?? 12, value.direction);
        } catch (error) {
          return `挖矿道没成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_collect',
      description: '捡附近地上掉的东西（8 格内，默认最多 4 个）。挖完矿、砍完树用；太远的先用 mc_goto 走过去。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 8, description: '最多捡几个，默认 4' } },
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.collect(value.limit ?? 4);
        } catch (error) {
          return `捡不了：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_eat',
      description: '吃东西回饥饿值。饥饿低了要记得吃，不然跑不动、回不了血。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.eat();
        } catch (error) {
          return `没吃成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_equip',
      description: '把背包里的东西换到手上或穿上身（头盔/胸甲/护腿/靴子会自动判断槽位）。',
      parameters: {
        type: 'object',
        properties: {
          item: { type: 'string', maxLength: 60, description: '物品 ID，例如 iron_pickaxe、iron_helmet、torch' },
        },
        required: ['item'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.equip(String(value.item));
        } catch (error) {
          return `换不了：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_drop',
      description: '从背包丢东西出去（给他、清背包）。',
      parameters: {
        type: 'object',
        properties: {
          item: { type: 'string', maxLength: 60 },
          count: { type: 'integer', minimum: 1, maximum: 64, description: '丢几个，默认 1' },
        },
        required: ['item'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.drop(String(value.item), value.count ?? 1);
        } catch (error) {
          return `丢不了：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_sleep',
      description: '天黑了回床睡觉：附近 16 格找床，走过去躺下。没到点会直接说不用睡。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.sleep();
        } catch (error) {
          return `睡不了：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_use',
      description: '右键用一个方块：按钮、拉杆、门、工作台、床、熔炉、箱子都走这里。离得远会先走过去。',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer', minimum: -30000000, maximum: 30000000 },
          y: { type: 'integer', minimum: -64, maximum: 320 },
          z: { type: 'integer', minimum: -30000000, maximum: 30000000 },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.use(Number(value.x), Number(value.y), Number(value.z));
        } catch (error) {
          return `用不了：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_place',
      description:
        '放一个手上的方块：不传坐标就放在脚边（插火把、垫脚下、随手放方块用这个，不用自己算坐标）；传坐标就放在那一格。生存模式要用背包里的存货，创造模式方块无限。目标格必须是空气，且四周有依托（邻居是实心方块）。',
      parameters: {
        type: 'object',
        properties: {
          block: { type: 'string', minLength: 1, maxLength: 60, description: '方块名，比如 oak_planks / dirt / cobblestone / torch' },
          x: { type: 'integer', minimum: -30000000, maximum: 30000000, description: '不填就放脚边' },
          y: { type: 'integer', minimum: -64, maximum: 320, description: '不填就放脚边（同层，别往上加一格）' },
          z: { type: 'integer', minimum: -30000000, maximum: 30000000, description: '不填就放脚边' },
          force: { type: 'boolean', description: '64 格内已经有一个同款台子时仍然要再放一个，才传 true' },
        },
        required: ['block'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        const hasCoords = value?.x !== undefined && value?.y !== undefined && value?.z !== undefined;
        try {
          if (!hasCoords) return await actions.placeNear(String(value.block), value.force ?? false);
          return await actions.place(
            String(value.block),
            Number(value.x),
            Number(value.y),
            Number(value.z),
            value.force ?? false,
          );
        } catch (error) {
          return `放不上：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_craft',
      description:
        '合成物品（木板 / 木棍 / 工作台 / 镐 / 剑 / 火把等）。先试不用工作台的 2×2 配方；做不了再找工作台。会报成品实际增加多少、材料用掉多少；材料不够会说缺什么。',
      parameters: {
        type: 'object',
        properties: {
          item: { type: 'string', minLength: 1, maxLength: 60, description: '物品 ID，比如 oak_planks / stick / wooden_pickaxe' },
          count: { type: 'integer', minimum: 1, maximum: 64, description: '合成几次（不是产出个数），默认 1' },
        },
        required: ['item'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.craft(String(value.item), value.count ?? 1);
        } catch (error) {
          return `没合成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_attack',
      description: '打最近的怪（不打他）。也可以指定名字只打某一种。只挥一下，打完会报目标还剩多少血；要不要继续打、要不要跑由我判断。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', maxLength: 40, description: '只打这个（如 zombie、cow）；不填就打最近的敌对生物' },
        },
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.attack(value?.target);
        } catch (error) {
          return `没打成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_chest',
      description:
        '开箱子/木桶：看里面有什么、拿东西出来、放东西进去。拿他箱子里的东西说一声就行，不用先问。不给坐标就用我笔记里自己放过的最近那个箱子/木桶（64 格内）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'take', 'put'], description: 'list 看、take 拿、put 放' },
          x: { type: 'integer', description: '箱子 x；不填就用笔记里自己放过的最近一个' },
          y: { type: 'integer', description: '箱子 y' },
          z: { type: 'integer', description: '箱子 z' },
          item: { type: 'string', maxLength: 60, description: '拿/放的物品 ID' },
          count: { type: 'integer', minimum: 1, maximum: 64, description: '多少个，默认 1' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.chest(value.action, value.x, value.y, value.z, value.item, value.count ?? 1);
        } catch (error) {
          return `箱子没开成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_smelt',
      description:
        '用熔炉烧东西：铁矿石→铁锭、金矿石→金锭、铜矿石→铜锭、沙子→玻璃、生肉→熟肉。燃料默认先烧木板 / 原木 / 木棍，煤和木炭留到最后。开炉会先把上一炉残留清出来单独报，只统计这一炉的产物；附近 8 格没有熔炉会翻笔记走 64 格内我放过的那个。',
      parameters: {
        type: 'object',
        properties: {
          item: { type: 'string', minLength: 1, maxLength: 60, description: '要烧的物品 ID，例如 raw_iron / sand / beef' },
          count: { type: 'integer', minimum: 1, maximum: 64, description: '烧几个，默认 1' },
        },
        required: ['item'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.smelt(String(value.item), value.count ?? 1);
        } catch (error) {
          return `没烧成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_build',
      description:
        '批量盖东西：把 from 到 to 这个长方体范围用同一种方块填上（只填空位，一次最多 32 个）。盖墙、铺地板、搭屋顶用这个，别一个方块一个方块地 mc_place。',
      parameters: {
        type: 'object',
        properties: {
          block: { type: 'string', minLength: 1, maxLength: 60, description: '方块 ID，例如 oak_planks / cobblestone / dirt' },
          from: {
            type: 'object',
            properties: {
              x: { type: 'integer' },
              y: { type: 'integer' },
              z: { type: 'integer' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
          },
          to: {
            type: 'object',
            properties: {
              x: { type: 'integer' },
              y: { type: 'integer' },
              z: { type: 'integer' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
          },
        },
        required: ['block', 'from', 'to'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.build(String(value.block), value.from, value.to);
        } catch (error) {
          return `盖不了：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_farm',
      description:
        '种地：till 锄地（要锄头）、plant 播种（要种子 / 胡萝卜 / 土豆，附近要有耕地）、harvest 收割（小麦 / 胡萝卜 / 土豆 / 甜菜）并顺手捡掉落物。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['till', 'plant', 'harvest'], description: 'till 锄地、plant 播种、harvest 收割' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.farm(value.action);
        } catch (error) {
          return `种地没成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_feed',
      description: '喂动物繁殖：手里拿着小麦 / 种子 / 胡萝卜 / 土豆点最近的牛 / 猪 / 羊 / 鸡等；可指定动物名。',
      parameters: {
        type: 'object',
        properties: {
          animal: { type: 'string', maxLength: 40, description: '只喂这种（如 cow / pig / sheep）；不填就喂最近的' },
        },
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.feed(value?.animal);
        } catch (error) {
          return `喂不了：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_anvil',
      description:
        '用铁砧：合并两个同类装备（修耐久 / 叠附魔）、或重命名物品，要站到铁砧旁边。action=combine 合并（item1 + item2，可选 name 一起起名）、action=rename 重命名（item1 + name）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['combine', 'rename'], description: 'combine 合并 / rename 重命名' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          item1: { type: 'string', maxLength: 60, description: '第一个物品名（rename 时是要改名的物品）' },
          item2: { type: 'string', maxLength: 60, description: '第二个物品名（combine 用）' },
          name: { type: 'string', maxLength: 35, description: '重命名 / 合并时一起起的新名字' },
        },
        required: ['action', 'x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.anvil(value.action, value.x, value.y, value.z, value.item1, value.item2, value.name);
        } catch (error) {
          return `没成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_enchant',
      description:
        '用附魔台给装备附魔，要站到附魔台旁边、背包要有青金石。item 是要附魔的装备名（iron_sword / diamond_pickaxe…），choice 是第几个附魔选项（0/1/2，越右经验花得越多）。',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          item: { type: 'string', maxLength: 60, description: '要附魔的装备名' },
          choice: { type: 'integer', minimum: 0, maximum: 2, description: '第几个附魔选项，默认 0' },
        },
        required: ['x', 'y', 'z', 'item'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.enchant(value.x, value.y, value.z, value.item, value.choice ?? 0);
        } catch (error) {
          return `没附成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_fish',
      description: '钓鱼：抛竿等鱼上钩，最多等 30 秒。要站水边、背包里要有鱼竿。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.fish();
        } catch (error) {
          return `没钓到：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_trade',
      description:
        '跟最近的村民 / 流浪商人交易。index 填 -1 先看有哪些交易（第几个 → 拿什么换什么）；看好了再填那个编号交易，count 是交易几次。',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'integer', minimum: -1, description: '-1 看交易列表，否则是第几个交易（0 开始）' },
          count: { type: 'integer', minimum: 1, maximum: 64, description: '交易几次，默认 1' },
        },
        required: ['index'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.trade(Number(value.index), value.count ?? 1);
        } catch (error) {
          return `没成：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_view',
      description: '打开一个工作台类方块看里面（砂轮 / 锻造台 / 切石机 / 制图台 / 织布机 / 酿造台都行）。只看不动；要合成 / 附魔 / 交易用各自专门的工具。',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer', minimum: -30000000, maximum: 30000000 },
          y: { type: 'integer', minimum: -64, maximum: 320 },
          z: { type: 'integer', minimum: -30000000, maximum: 30000000 },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.viewContainer(Number(value.x), Number(value.y), Number(value.z));
        } catch (error) {
          return `看不了：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_follow',
      description: '跟着某个玩家走（保持一定距离，会一直跟着直到 mc_stop 或换目标）。陪他玩、一起跑图时用。',
      parameters: {
        type: 'object',
        properties: {
          player: { type: 'string', maxLength: 16, description: '要跟的人的游戏 ID' },
          distance: { type: 'number', minimum: 1, maximum: 16, description: '保持多少格，默认 3' },
        },
        required: ['player'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里，先 mc_join。';
        try {
          return await actions.follow(String(value.player), value.distance ?? 3);
        } catch (error) {
          return `跟不了：${message(error)}`;
        }
      },
    });

    tool({
      name: 'mc_stop',
      description: '立刻停手：停止走路、停止跟随、停止挖掘。走错地方或挖错东西时用。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const denied = gate();
        if (denied) return denied;
        if (!session.connected) return '我现在不在游戏里。';
        try {
          return await actions.stop();
        } catch (error) {
          return `停不下来：${message(error)}`;
        }
      },
    });

    /*
     * mc_do：一次调用连着做完一串动作（抄自 minecraft-numen 的「一次跑几十步」那条思路）。
     * 不走 tool() 那个 helper —— 批量的总时长得比单步的 180 秒长。
     */
    disposers.push(
      options.register({
        name: 'mc_do',
        description:
          '一次给一串动作，连着做完再回话——省得一步一个来回。每步是 {action, 参数}，按顺序执行；默认哪一步没成就停下（onError=continue 就跳过接着做）。适合「先挖 8 个石头、顺手捡东西、回来路上插一根火把」这种连着几步的小活；超过 24 步就拆两次说。要中途看情况再决定的地方别用它——自己做完一步 mc_look 看一眼再说。',
        parameters: {
          type: 'object',
          properties: {
            steps: {
              type: 'array',
              minItems: 1,
              maxItems: 24,
              description: '按顺序要做的动作',
              items: {
                type: 'object',
                properties: {
                  action: {
                    type: 'string',
                    enum: STEP_ACTIONS,
                    description: '动作名（跟单个工具去掉 mc_ 前缀一样：goto / mine / craft …）',
                  },
                  times: { type: 'integer', minimum: 1, maximum: 16, description: '这一步连着做几次，默认 1' },
                  x: { type: 'integer' },
                  y: { type: 'integer' },
                  z: { type: 'integer' },
                  range: { type: 'number' },
                  dig: { type: 'boolean' },
                  block: { type: 'string' },
                  item: { type: 'string' },
                  count: { type: 'integer' },
                  length: { type: 'integer' },
                  limit: { type: 'integer' },
                  force: { type: 'boolean' },
                  direction: { type: 'string', enum: ['north', 'south', 'east', 'west'] },
                  kind: { type: 'string', enum: ['till', 'plant', 'harvest'], description: 'farm 的子动作' },
                  animal: { type: 'string' },
                  target: { type: 'string' },
                  from: {
                    type: 'object',
                    properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } },
                    required: ['x', 'y', 'z'],
                    additionalProperties: false,
                  },
                  to: {
                    type: 'object',
                    properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } },
                    required: ['x', 'y', 'z'],
                    additionalProperties: false,
                  },
                },
                required: ['action'],
                additionalProperties: true,
              },
            },
            onError: {
              type: 'string',
              enum: ['stop', 'continue'],
              description: '某一步没成怎么办：stop 停下（默认）/ continue 跳过接着做',
            },
            budgetMs: {
              type: 'number',
              minimum: 5000,
              maximum: 600000,
              description: '这一串最多花多少毫秒，默认 240000（4 分钟）',
            },
          },
          required: ['steps'],
          additionalProperties: false,
        },
        output,
        timeoutMs: 600_000,
        async execute(/** @type {any} */ value) {
          const denied = gate();
          if (denied) return denied;
          if (!session.connected) return '我现在不在游戏里，先 mc_join。';
          try {
            return await runSteps({
              steps: value?.steps,
              actions,
              session,
              onError: value?.onError,
              budgetMs: value?.budgetMs,
              checkStop: () => isPlayStopped(options?.stopFile ?? options?.cfg?.stopFile),
              logger,
            });
          } catch (error) {
            return `这一串没跑完：${message(error)}`;
          }
        },
      }),
    );
  }

  if (notes) {
    tool({
      name: 'mc_note',
      description:
        '记我自己的游戏笔记：目标（想做什么）、家在哪、地标（菜地/矿洞/要塞）、里程碑、这一轮干了什么。action=show 看一眼现在的笔记。每次 mc_look 都会自动带上，所以目标要写清楚。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['show', 'add'], description: 'show 看笔记、add 记一条' },
          kind: {
            type: 'string',
            enum: ['goal', 'home', 'mark', 'milestone', 'session'],
            description: 'add 时的类型：目标 / 家 / 地标 / 里程碑 / 这次玩了啥',
          },
          text: { type: 'string', maxLength: 200, description: '要记的内容（home/mark 时是名字）' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          radius: { type: 'number', minimum: 1, maximum: 64, description: '地标半径，默认 8' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(/** @type {any} */ value) {
        const denied = gate();
        if (denied) return denied;

        const data = await notes.load(world);
        if (value.action === 'show') return notes.brief(data) || '还没记过什么。';

        const text = String(value.text ?? '').trim();
        if (!text) return '要记什么？给我一句话';

        if (value.kind === 'goal') {
          data.goals = [...data.goals, text].slice(-10);
          await notes.save(data);
          return `记下目标：${text}`;
        }
        if (value.kind === 'milestone') {
          data.milestones = [...data.milestones, text].slice(-60);
          await notes.save(data);
          return `记下里程碑：${text}`;
        }
        if (value.kind === 'home') {
          if (value.x === undefined || value.y === undefined || value.z === undefined) return '记家要给我坐标（x / y / z）';
          data.home = { x: value.x, y: value.y, z: value.z };
          await notes.save(data);
          return `记住家了：${value.x}, ${value.y}, ${value.z}`;
        }
        if (value.kind === 'mark') {
          if (value.x === undefined || value.y === undefined || value.z === undefined) return '记地标要给我坐标（x / y / z）';
          data.marks = [
            ...data.marks,
            { name: text, x: value.x, y: value.y, z: value.z, radius: value.radius ?? 8 },
          ].slice(-40);
          await notes.save(data);
          return `记下地标「${text}」：${value.x}, ${value.y}, ${value.z}（半径 ${value.radius ?? 8}）`;
        }
        data.sessions = [...data.sessions, { at: new Date().toISOString(), text }];
        await notes.save(data);
        return `记下一笔：${text}`;
      },
    });
  }

  return { tools: disposers, dispose: () => disposers.forEach((dispose) => dispose()) };
}