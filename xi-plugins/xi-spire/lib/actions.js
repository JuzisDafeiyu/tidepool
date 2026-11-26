// @ts-check
/**
 * 玩杀戮尖塔：手脚
 *
 * 只把「她想干什么」翻译成 CommunicationMod 的命令字符串，不判断该不该干。
 * 命令集（大小写不敏感，游戏按行读）：
 *   STATE / START <职业> [进阶] [种子] / PLAY <手牌序号> [目标序号] / END /
 *   CHOOSE <序号或名字> / POTION Use|Discard <药水槽> [目标] / PROCEED / RETURN /
 *   KEY <键名> / CLICK Left|Right <X> <Y> / WAIT <帧>
 *
 * 手牌序号是 1 起始（和游戏里卡牌编号一致），敌人目标是 0 起始。
 */

/** 可玩的四个角色（CommunicationMod 的 START 只认这些枚举名） */
export const SPIRE_CLASSES = ['IRONCLAD', 'THE_SILENT', 'DEFECT', 'WATCHER'];

/** 单飞：游戏里每次只跑一条命令，避免同批 tool_call 交错 */
class SerialQueue {
  constructor() {
    /** @type {Promise<any>} */
    this.chain = Promise.resolve();
  }

  /**
   * @param {string} _key
   * @param {() => Promise<any>} run
   */
  run(_key, run) {
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

export class SpireActions {
  /**
   * @param {{session:any, logger:any}} options
   */
  constructor(options) {
    this.session = options.session;
    this.logger = options.logger;
    this.queue = new SerialQueue();
  }

  /** 跑一条命令，返回新状态（超时就返回当前状态） @param {string} line */
  run(line) {
    const label = line.split(' ')[0] ?? 'STS';
    return this.queue.run(`sts:${label}`, () => {
      this.logger?.debug?.(`[STS] 命令：${line}`);
      return this.session.command(line);
    });
  }

  /** 开一局：职业必填，进阶 / 种子可选 @param {string} hero @param {number} [ascension] @param {string} [seed] */
  async start(hero, ascension = 0, seed = '') {
    const parts = ['START', String(hero)];
    if (ascension > 0 || seed) parts.push(String(Math.max(0, Math.min(20, Number(ascension) || 0))));
    if (seed) parts.push(String(seed).replace(/\s+/g, ''));
    return this.run(parts.join(' '));
  }

  /** 打出手牌：序号 1 起始；需要目标的牌要带 target（0 起始） @param {number} cardIndex @param {number} [targetIndex] */
  async play(cardIndex, targetIndex) {
    const index = Math.floor(Number(cardIndex));
    if (!(index >= 1)) throw new Error('手牌序号从 1 开始（1 = 最左边那张）。');

    /*
     * 20261107：先看一眼当前局面，把 target 用不用对。
     * 起因：她给一张不需要目标的牌带了 target=0，CommunicationMod 直接回
     * `Selected card cannot be played with the selected target.`，然后她拿着同一条命令
     * 反复重发（bridge.log 12:06 两连 `PLAY 3 0`），人看着就像「卡住 / 掉回主菜单」。
     * 这里改成：不需要目标的牌就按 `PLAY n` 发；需要却没给 target，就明确要她说目标是谁。
     */
    let needsTarget = null;
    try {
      /*
       * 20261117 真机（PLAY 4 0 被拒，报「Selected card cannot be played with the selected target.」）：
       * 根因是**手里这份局面可能是上一拍的**——刚打完一张牌，seq 涨了，但推过来的那一帧
       * 手牌还没重排，按它算出来的序号就指到别的牌上（给一张「不需要目标」的牌带了 target）。
       * 所以出牌前先发一条 `STATE` 同步一次，拿到的才真是"现在这手牌"。
       */
      await this.run('STATE');
      const state = await this.session.state();
      const combat = state?.game_state?.combat_state ?? state?.game_state?.combat ?? null;
      const hand = combat?.hand ?? [];
      const card = hand[index - 1];
      if (card) needsTarget = card.has_target === true;
      /*
       * 20261118 真机：target 指向已经死掉的那只时，游戏回
       * 「Selected card cannot be played with the selected target.」。
       * `monsters` 里的死怪会保留槽位（`is_gone: true`），所以先替她看一眼。
       */
      if (needsTarget === true && targetIndex !== undefined) {
        const monsters = combat?.monsters ?? [];
        const picked = monsters[Number(targetIndex)];
        if (picked && (picked.is_gone === true || (picked.current_hp ?? 0) <= 0)) {
          const alive = monsters
            .map((monster, i) => ({ monster, i }))
            .filter(({ monster }) => monster.is_gone !== true && (monster.current_hp ?? 0) > 0)
            .map(({ i }) => i);
          throw new Error(
            `target ${targetIndex} 是已经死掉的那只（序号不重排，死怪留着空号）。现在活着的是 ${alive.join('、') || '（没有）'}，按这些序号再打。`,
          );
        }
      }
    } catch {
      /* 读不到局面就按她给的来 */
    }

    if (needsTarget === false && targetIndex !== undefined) {
      this.logger?.debug?.(`[STS] 第 ${index} 张不需要目标，忽略 target=${targetIndex}`);
      targetIndex = undefined;
    }
    if (needsTarget === true && targetIndex === undefined) {
      throw new Error(`第 ${index} 张需要目标（这是攻击牌）：带上 target，敌人序号从 0 开始。`);
    }

    const line =
      targetIndex === undefined
        ? `PLAY ${index}`
        : `PLAY ${index} ${Math.max(0, Math.floor(Number(targetIndex)))}`;
    const next = await this.run(line);
    /*
     * 20261117 真机：PLAY 4 0 被游戏拒了（「Selected card cannot be played with the selected target.」），
     * 而错误帧没有 game_state → 之后每句 sts_look 都在把同一句错误当结果抛，看着像整个卡死。
     * session.state() 已经不让错误帧覆盖好局面了；这里再把话说清楚：这条命令没生效、局面没变。
     */
    if (next?.lastError) {
      return `这条没打出去：游戏没收（${next.lastError}）。局面没动，别把同一条再发一遍——先 sts_look 看一眼手牌序号再出。`;
    }
    return next;
  }

  /** 结束回合 */
  async endTurn() {
    return this.run('END');
  }

  /** 在当前界面做选择：可以传序号，也可以传 choice_list 里的名字 @param {number|string} choice */
  async choose(choice) {
    const value = typeof choice === 'number' ? String(Math.floor(choice)) : String(choice).trim();
    if (!value) throw new Error('要选什么没给（序号或名字）。');
    return this.run(`CHOOSE ${value}`);
  }

  /** 用药水 / 丢药水：槽位 0 起始 @param {'use'|'discard'} action @param {number} slot @param {number} [targetIndex] */
  async potion(action, slot, targetIndex) {
    const index = Math.max(0, Math.floor(Number(slot)));
    const verb = action === 'use' ? 'Use' : 'Discard';
    const line =
      targetIndex === undefined
        ? `POTION ${verb} ${index}`
        : `POTION ${verb} ${index} ${Math.max(0, Math.floor(Number(targetIndex)))}`;
    return this.run(line);
  }

  /** 点右侧按钮（推进到下一界面） */
  async proceed() {
    return this.run('PROCEED');
  }

  /** 点左侧按钮 / 跳过（卡牌奖励的 skip 也走它） */
  async back() {
    return this.run('RETURN');
  }

  /** 按一个游戏内按键（Confirm / End_Turn / Map 等） @param {string} name */
  async key(name) {
    const safe = String(name).trim();
    if (!/^[A-Za-z_]+$/.test(safe)) throw new Error(`键名不合法：${name}`);
    return this.run(`KEY ${safe}`);
  }

  /** 点屏幕坐标（左键/右键；1920×1080 坐标空间，与游戏实际分辨率无关） @param {'left'|'right'} button @param {number} x @param {number} y */
  async click(button, x, y) {
    const btn = button === 'right' ? 'Right' : 'Left';
    return this.run(`CLICK ${btn} ${Math.round(Number(x))} ${Math.round(Number(y))}`);
  }

  /** 等几帧 / 等状态变化 @param {number} [frames] */
  async wait(frames = 100) {
    return this.run(`WAIT ${Math.max(1, Math.floor(Number(frames) || 100))}`);
  }
}