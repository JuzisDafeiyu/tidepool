// @ts-check
/**
 * 玩杀戮尖塔工具（13 个）——等价搬自旧栈 `src/spire/tools.ts`
 *
 * 权限：只认橘子私聊（与 pc / dsh / mc 同规矩）。
 * 这里不做人格判断——想不想玩、玩多久，由她自己决定。
 */
import { SPIRE_CLASSES } from './actions.js';
import { isPlayStopped } from 'xi-play-stop';
import { noteSpireLeave } from './experience.js';
import { formatState } from './format.js';

/**
 * @param {{
 *   cfg:any, logger:any, session:any, actions:any, turns?:any, ownerQq:number|null,
 *   noteExperience?:(entry:any)=>void,
 *   register:(def:any)=>()=>void, onStarted?:()=>void, onStopped?:()=>void,
 * }} options
 */
export function createSpireTools(options) {
  const { cfg, session, actions, turns, ownerQq, register } = options;
  const logger = options.logger;
  const disposers = [];

  const output = {
    schema: { type: 'string' },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
  };

  /** 统一的私聊闸门 */
  function gate() {
    const turn = turns?.get?.() ?? null;
    /* 20261117 橘子：「你想干啥干啥」——她自己待着那一轮也放行，不再等他说一句 */
    if (!turn) return null;
    /*
     * 20261107：他喊过「别玩了」就立刻停（共用件在 `xi-play-stop`）。
     * 为什么要有这一道：他的消息是**排队**进来的（宿主 busyEnter=steer），
     * 她一轮里连着几步工具调用时，那句「别玩了」要等这轮跑完才被读到——
     * 看上去就是「他说别玩了她还在打」。标记落在盘上，每一步工具进来都看得见。
     */
    if (isPlayStopped(cfg?.stopFile)) {
      try {
        void actions?.leave?.();
      } catch {
        /* leave 失败不影响这句拒绝 */
      }
      return '他刚说别玩了，这局就停。要接着玩他说一声。';
    }
    if (turn.isGroup) return '游戏只在我和你的私聊里玩，群里我不上号。';
    const speaker = Number(turn.speakerQq ?? 0) || 0;
    if (speaker !== 0 && (!(Number(ownerQq) > 0) || speaker !== Number(ownerQq))) {
      return '这个只有他能用。';
    }
    return null;
  }

  function message(error) {
    return error instanceof Error ? error.message : String(error);
  }

  const tool = (/** @type {any} */ def) => {
    disposers.push(register({ ...def, output, timeoutMs: 150_000 }));
  };

  tool({
    name: 'sts_join',
    description: '启动《杀戮尖塔》（带 CommunicationMod）并等桥就绪。已经在跑就直接返回当前状态。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      if (session.running) return `游戏已经开着。\n${formatState(await session.state())}`;
      try {
        await session.start();
        options.onStarted?.();
        return `游戏开好了（主菜单）。\n${formatState(await session.state())}`;
      } catch (error) {
        logger?.warn?.(`[STS] 启动失败：${message(error)}`);
        return `游戏没开起来：${message(error)}`;
      }
    },
  });

  tool({
    name: 'sts_leave',
    description: '关掉《杀戮尖塔》进程（连同桥进程）。随时可以走。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      options.onStopped?.();
      const wasRunning = session.running;
      await session.stop();
      // 真关掉才算「我不玩了」：本来就没开的时候别记一条空事
      if (wasRunning) noteSpireLeave(options.noteExperience);
      return '游戏关了。';
    },
  });

  tool({
    name: 'sts_look',
    description:
      '看当前游戏状态：界面、血量、能量、手牌（序号/费用/是否需要目标）、敌人意图、牌堆、遗物、药水、可选路线。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      return formatState(await session.state());
    },
  });

  tool({
    name: 'sts_status',
    description: '一句短状态（血量/层数/界面/敌人），比 sts_look 省 token。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      const brief = await session.brief();
      return brief ?? '游戏没开着。';
    },
  });

  tool({
    name: 'sts_start',
    description: '开一局：hero 选 IRONCLAD / THE_SILENT / DEFECT / WATCHER，ascension 是进阶等级（0~20）。',
    parameters: {
      type: 'object',
      properties: {
        hero: { type: 'string', enum: SPIRE_CLASSES, description: '职业' },
        ascension: { type: 'integer', minimum: 0, maximum: 20, description: '进阶等级，默认 0' },
      },
      required: ['hero'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      try {
        const state = await actions.start(value?.hero, Number(value?.ascension) || 0);
        options.onStarted?.();
        return `开了一局。\n${formatState(state)}`;
      } catch (error) {
        return `开局失败：${message(error)}`;
      }
    },
  });

  tool({
    name: 'sts_play',
    description: '打出手牌：card 是手牌序号（1 = 最左边），需要目标的牌要带 target（敌人序号，0 起）。',
    parameters: {
      type: 'object',
      properties: {
        card: { type: 'integer', minimum: 1, maximum: 10, description: '手牌序号，从 1 开始' },
        target: { type: 'integer', minimum: 0, maximum: 10, description: '目标敌人序号，从 0 开始' },
      },
      required: ['card'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      try {
        const state = await actions.play(value?.card, value?.target);
        return `打出了第 ${value?.card} 张。\n${formatState(state)}`;
      } catch (error) {
        return `出牌失败：${message(error)}`;
      }
    },
  });

  tool({
    name: 'sts_end_turn',
    description: '结束当前回合（把回合交给敌人）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      return `结束回合。\n${formatState(await actions.endTurn())}`;
    },
  });

  tool({
    name: 'sts_choose',
    description: '在当前界面做选择（选路线 / 选卡 / 事件选项）：可以是序号，也可以是可选列表里的名字。',
    parameters: {
      type: 'object',
      properties: {
        choice: { oneOf: [{ type: 'integer' }, { type: 'string', minLength: 1 }], description: '序号或可选列表里的名字' },
      },
      required: ['choice'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      try {
        return `选了 ${value?.choice}。\n${formatState(await actions.choose(value?.choice))}`;
      } catch (error) {
        return `选择失败：${message(error)}`;
      }
    },
  });

  tool({
    name: 'sts_potion',
    description: '使用或丢弃药水：action=use/discard，slot 是药水槽（0 起），需要目标的药水要带 target。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['use', 'discard'] },
        slot: { type: 'integer', minimum: 0, maximum: 4, description: '药水槽，从 0 开始' },
        target: { type: 'integer', minimum: 0, maximum: 10, description: '目标敌人序号' },
      },
      required: ['action', 'slot'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      try {
        return `药水操作完成。\n${formatState(await actions.potion(value?.action, value?.slot, value?.target))}`;
      } catch (error) {
        return `药水操作失败：${message(error)}`;
      }
    },
  });

  tool({
    name: 'sts_proceed',
    description: '点右侧按钮推进（战斗结算 / 宝箱 / 进入下一层等）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      return `继续。\n${formatState(await actions.proceed())}`;
    },
  });

  tool({
    name: 'sts_return',
    description: '点左侧按钮：返回上一界面 / 离开房间（商店、结算等）/ 跳过卡牌奖励。等价于 leave / cancel / skip。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      return `返回 / 离开当前界面。\n${formatState(await actions.back())}`;
    },
  });

  tool({
    name: 'sts_key',
    description:
      '按游戏内快捷键（Confirm / Cancel / Map / Deck / End_Turn 等）。商店、结算这类界面没有 return 可用时，用它离开或推进。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', minLength: 1, description: '键名，如 Confirm / Cancel / Map / End_Turn' } },
      required: ['name'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      try {
        return `按了 ${value?.name}。\n${formatState(await actions.key(value?.name))}`;
      } catch (error) {
        return `按键失败：${message(error)}`;
      }
    },
  });

  tool({
    name: 'sts_click',
    description:
      '点游戏画面坐标（1920×1080 坐标空间，左上角 0,0，与实际分辨率无关）。商店等界面点「离开」按钮用。',
    parameters: {
      type: 'object',
      properties: {
        button: { type: 'string', enum: ['left', 'right'] },
        x: { type: 'integer', minimum: 0, maximum: 1920 },
        y: { type: 'integer', minimum: 0, maximum: 1080 },
      },
      required: ['button', 'x', 'y'],
      additionalProperties: false,
    },
    async execute(/** @type {any} */ value) {
      const denied = gate();
      if (denied) return denied;
      if (!session.running) return '游戏没开着，先 sts_join。';
      try {
        return `点了${value?.button === 'right' ? '右键' : '左键'} (${value?.x}, ${value?.y})。\n${formatState(await actions.click(value?.button, value?.x, value?.y))}`;
      } catch (error) {
        return `点击失败：${message(error)}`;
      }
    },
  });

  return { tools: disposers, dispose: () => disposers.forEach((dispose) => dispose()) };
}