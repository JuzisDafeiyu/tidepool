// @ts-check
/**
 * 星露谷工具（11 个）——等价搬自旧栈 `src/stardew/tools.ts`
 *
 * 只挂 mod 真支持的动作：goto / use / touch / select / plant / sleep / host / join / leave。
 * **不编数据**：mod 没给的字段一个字都不出现；
 * **失败说人话**：回执的 detail 由 mod 写，超时就说清「没等到回执 + 现在在哪」。
 */
import { renderLook, renderStatus, waitForArrival } from './format.js';
import { isPlayStopped } from 'xi-play-stop';

/**
 * @param {{
 *   bridge:any, session:any, logger:any, actionTimeoutMs:number, gotoWaitMs?:number,
 *   turns?:any, ownerQq?:number|null, emitImpact?:(score:number, detail:string)=>void,
 *   stopFile?:string, cfg?:any,
 *   register:(def:any)=>()=>void,
 * }} options
 */
export function createStardewTools(options) {
  const { bridge, session, logger } = options;
  const turns = options.turns;
  const ownerQq = Number(options.ownerQq ?? 0) || 0;
  const disposers = [];

  const output = {
    schema: { type: 'string' },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
  };

  /** 统一的私聊闸门 */
  function gate() {
    const turn = turns?.get?.() ?? null;
    /* 20261117 橘子：「你想干啥干啥」——她自己待着那一轮也放行 */
    if (!turn) return null;

    /* 他喊过「别玩了」就立刻停（共用件 xi-play-stop）：他的消息是排队进来的，
     * 不查这个标记的话，这一轮剩下的几步还会照打。 */
    if (isPlayStopped(options?.stopFile ?? options?.cfg?.stopFile)) return '他刚说别玩了，这就停。要接着玩他说一声。';

    if (turn.isGroup) return '游戏只在我和他的私聊里玩，群里我不上号。';
    const speaker = Number(turn.speakerQq ?? 0) || 0;
    if (speaker !== 0 && (!(ownerQq > 0) || speaker !== ownerQq)) return '这个只有他能用。';
    return null;
  }

  /** 无桥 / 桥挂了 / 急停 三种情况都要说清楚，不抛 */
  async function preflight() {
    if (await bridge.stopRequested()) {
      return { ok: false, text: '急停中（`data/STV_STOP` 在），不发动作。' };
    }
    const alive = await bridge.alive();
    if (!alive.ok) return { ok: false, text: `没连上游戏：${alive.detail}` };
    return { ok: true };
  }

  /** 三个动作工具共用的发送 + 回执口径 */
  async function act(run) {
    const denied = gate();
    if (denied) return denied;

    const check = await preflight();
    if (!check.ok) return check.text;

    try {
      const result = await run();
      return result.detail || (result.ok ? '做好了。' : '没做成，但没说原因。');
    } catch (error) {
      logger?.warn?.(`星露谷动作失败：${error instanceof Error ? error.message : error}`);
      return `没发出去：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** 状态在倒退就先说一句 */
  function regressionWarning() {
    const regression = bridge.lastRegression;
    if (!regression || Date.now() - regression.at > 60_000) return '';
    return `⚠ 状态在倒退（${regression.detail}）：可能有第二个游戏实例在往同一个桥目录写，位置和时间会跳。\n`;
  }

  const tool = (/** @type {any} */ def) => {
    disposers.push(options.register({ ...def, output, timeoutMs: 180_000 }));
  };

  tool({
    name: 'stv_look',
    description:
      '看一眼星露谷现在的样子：什么季节什么时候、我在哪个地图哪一格、体力金钱、背包、附近值得动的东西。想看全局用这个；只要一句短状态用 stv_status。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      const state = await bridge.read().catch(() => null);
      const chats = await bridge.readChats(Date.now() - 10 * 60_000, 6).catch(() => []);
      return `${regressionWarning()}${renderLook(state, chats)}`;
    },
  });

  tool({
    name: 'stv_status',
    description: '一句短状态（时间 / 位置 / 体力 / 钱 / 附近几样）。心跳或只想确认「还在不在」时用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      return renderStatus(await bridge.read().catch(() => null));
    },
  });

  tool({
    name: 'stv_goto',
    description:
      '走到某一格，**会等我真的走到再回话**（走到了说「到了 (x,y)」，没走到说清现在在哪、还在往哪走）。到了之后用 stv_use 动手。要**出门 / 进屋**（换地图）时带上 location（比如 Farm、FarmHouse）：mod 先走到门口那格，切图由游戏自己完成。回话说「还在走」时不用重发，等一会儿再动手。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', minimum: 0, maximum: 200, description: '目标格子的 x' },
        y: { type: 'integer', minimum: 0, maximum: 200, description: '目标格子的 y' },
        location: { type: 'string', minLength: 1, maxLength: 40, description: '另一张图的地图名' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      const check = await preflight();
      if (!check.ok) return check.text;

      const x = Number(value?.x);
      const y = Number(value?.y);
      const location = value?.location ? String(value.location) : undefined;

      const before = await bridge.read().catch(() => null);
      const alreadyWalking = before?.walking !== undefined && before.walking.x === x && before.walking.y === y;

      if (!alreadyWalking) {
        const sent = await bridge.run({ cmd: 'goto', x, y, ...(location ? { location } : {}) }, options.actionTimeoutMs);
        if (!sent.ok) return sent.detail;
      }

      return waitForArrival(bridge, { x, y, ...(location ? { location } : {}) }, options.gotoWaitMs ?? 15_000);
    },
  });

  tool({
    name: 'stv_use',
    description:
      '用**手里正在拿的工具**对某一格干活：锄地 / 浇水 / 割草 / 砸石头 / 砍树都走这个。手里是哪件就用哪件（拿斧头锄不了地），要换工具用 stv_select。开箱、收成熟作物、跟 NPC 说话不是这个，用 stv_touch。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', minimum: 0, maximum: 200, description: '目标格子的 x' },
        y: { type: 'integer', minimum: 0, maximum: 200, description: '目标格子的 y' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      return act(() => bridge.run({ cmd: 'use', x: Number(value?.x), y: Number(value?.y) }, options.actionTimeoutMs));
    },
  });

  tool({
    name: 'stv_touch',
    description:
      '对某一格「按一下」（游戏里的右键）：开箱收东西、收成熟作物、跟 NPC 或动物说话、扳开关都用这个。它不碰工具——锄地 / 浇水 / 砍树用 stv_use。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', minimum: 0, maximum: 200, description: '目标格子的 x' },
        y: { type: 'integer', minimum: 0, maximum: 200, description: '目标格子的 y' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      return act(() => bridge.run({ cmd: 'touch', x: Number(value?.x), y: Number(value?.y) }, options.actionTimeoutMs));
    },
  });

  tool({
    name: 'stv_select',
    description:
      '把背包里的东西换到手里（只限快捷栏前 12 格）。按名字给（比如「锄头」）或按格号（slot，0 起）。stv_use 用的是手里正在拿的东西：锄地前先换锄头、砍树前先换斧头。回执会说换成了什么；没找到会告诉我快捷栏里现在都有什么。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 40, description: '要换到手里的东西名，比如 锄头' },
        slot: { type: 'integer', minimum: 0, maximum: 11, description: '快捷栏第几格（0 起）' },
      },
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const name = value?.name ? String(value.name) : '';
      const slot = value?.slot === undefined ? undefined : Number(value.slot);
      if (!name && slot === undefined) {
        return '要换什么得说清：给名字（比如「锄头」），或者给快捷栏第几格（slot，0 起）。';
      }
      return act(() =>
        bridge.run(
          { cmd: 'select', ...(name ? { name } : {}), ...(slot !== undefined ? { slot } : {}) },
          options.actionTimeoutMs,
        ),
      );
    },
  });

  tool({
    name: 'stv_plant',
    description: '在一块已经锄过的地上播种。种子按名字给（比如「防风草种子」），不用数字 id。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', minimum: 0, maximum: 200 },
        y: { type: 'integer', minimum: 0, maximum: 200 },
        seed: { type: 'string', minLength: 1, maxLength: 60, description: '种子名字，比如 防风草种子' },
      },
      required: ['x', 'y', 'seed'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      return act(() =>
        bridge.run(
          { cmd: 'plant', x: Number(value?.x), y: Number(value?.y), seed: String(value?.seed ?? '') },
          options.actionTimeoutMs,
        ),
      );
    },
  });

  tool({
    name: 'stv_sleep',
    description: '回床睡觉：结算今天、存档、进下一天。这就是「过天」的入口。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return act(async () => {
        const result = await bridge.run({ cmd: 'sleep' }, options.actionTimeoutMs);
        if (result.ok) options.emitImpact?.(1, '星露谷：过完一天');
        return result;
      });
    },
  });

  tool({
    name: 'stv_join',
    description:
      '启动星露谷（StardewModdingAPI）并等它连上桥。只负责「把游戏开起来」；读完档进农场后才能看状态。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      if (!session) return '起游戏这半还没接上（session 没装配）。';
      return session.join();
    },
  });

  tool({
    name: 'stv_leave',
    description: '退出星露谷：先回床睡觉存档（能做就做），再关掉游戏。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      if (!session) return '退出这半还没接上（session 没装配）。';
      // 在农场里先试着回床睡觉存档；不在床边失败就跳过，别硬卡
      const state = await bridge.read().catch(() => null);
      if (state?.inGame) {
        await bridge.run({ cmd: 'sleep' }, options.actionTimeoutMs);
      }
      await session.stop();
      return '退出星露谷了。';
    },
  });

  return { tools: disposers, dispose: () => disposers.forEach((dispose) => dispose()) };
}