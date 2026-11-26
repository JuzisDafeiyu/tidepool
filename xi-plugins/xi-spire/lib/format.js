// @ts-check
/**
 * 把 CommunicationMod 的状态压成她好读的文本（结构化，不截图）
 */

/** 界面类型 → 她在干什么 */
const SCREEN_LABEL = {
  NONE: '战斗中',
  MAP: '选路线',
  CARD_REWARD: '选卡奖励',
  COMBAT_REWARD: '战斗结算',
  BOSS_REWARD: 'Boss 遗物',
  SHOP: '商店',
  REST: '休息处（篝火）',
  EVENT: '事件',
  CHEST: '宝箱',
  GRID: '选牌',
  HAND_SELECT: '手牌选择',
  GAME_OVER: '这局结束了',
  MAIN_MENU: '主菜单',
};

/**
 * @param {any} state
 * @returns {string}
 */
export function formatState(state) {
  if (!state) return '还没收到游戏状态（桥可能还没就绪）。';
  // 无效命令（如商店里发 PROCEED）会得到一条没有 in_game 的错误状态，
  // 不能当成「还在主菜单」，否则会误判成「掉回主菜单」并反复重开。
  if (state.error) {
    return `游戏报错：${state.error}`;
  }
  if (!state.in_game) {
    const commands = (state.available_commands ?? []).join(' / ') || '（无）';
    return `还在主菜单（可用命令：${commands}）。想开一局用 sts_start。`;
  }

  const game = state.game_state ?? {};
  const lines = [];
  const screen = game.screen_type ?? 'NONE';
  lines.push(
    `【${SCREEN_LABEL[screen] ?? screen}】${game.class ?? '?'} · 第 ${game.act ?? '?'} 幕 / 第 ${game.floor ?? '?'} 层`,
  );

  const combat = game.combat_state;
  const self = combat?.player;
  const hp = self?.current_hp ?? game.current_hp;
  const maxHp = self?.max_hp ?? game.max_hp;
  lines.push(
    `我：HP ${hp ?? '?'}/${maxHp ?? '?'}${self?.block !== undefined ? ` · 格挡 ${self.block}` : ''}` +
      `${self?.energy !== undefined ? ` · 能量 ${self.energy}` : ''}` +
      ` · 金币 ${game.gold ?? '?'}` +
      (game.ascension_level ? ` · 进阶 ${game.ascension_level}` : ''),
  );

  if (combat) {
    const hand = (combat.hand ?? []).map((card, index) => {
      const cost = card.cost === undefined ? '?' : card.cost === -1 ? 'X' : card.cost;
      const target = card.has_target ? '→需目标' : '';
      const playable = card.is_playable === false ? '（打不出）' : '';
      return `${index + 1}. ${card.name ?? card.id ?? '?'}[${cost}]${target}${playable}`;
    });
    if (hand.length > 0) lines.push(`手牌：\n${hand.join('\n')}`);

    /*
     * 20261118 真机（PLAY 1 0 被拒：「Selected card cannot be played with the selected target.」）：
     * 原来这里 `filter` 掉死怪之后**重新从 0 编号**，可游戏里的 target 用的是 `monsters` 的**原始下标**——
     * 一只怪死了，列表一重排，后面每一只的序号都往前挪一格，她照着屏幕上的号打出去就打到死怪身上。
     * 所以编号一律用原始下标（死的不显示，但活的序号不重排）。
     */
    const monsters = (combat.monsters ?? [])
      .map((monster, index) => ({ monster, index }))
      .filter(({ monster }) => (monster.current_hp ?? 0) > 0);
    if (monsters.length > 0) {
      const rows = monsters.map(({ monster, index }) => {
        const intent = monster.intent && monster.intent !== 'UNKNOWN' ? `意图 ${monster.intent}` : '意图未知';
        const damage =
          monster.move_adjusted_damage !== undefined
            ? ` ${monster.move_adjusted_damage}${monster.move_hits && monster.move_hits > 1 ? `×${monster.move_hits}` : ''}`
            : '';
        return (
          `  ${index}. ${monster.name ?? monster.id ?? '?'} ${monster.current_hp}/${monster.max_hp}` +
          `${monster.block ? ` 格挡${monster.block}` : ''} · ${intent}${damage}`
        );
      });
      lines.push(`敌人（序号是打牌的目标序号，0 起；可能有空号＝那只已经死了）：\n${rows.join('\n')}`);
    }

    lines.push(
      `牌堆：抽牌堆 ${combat.draw_pile?.length ?? '?'} / 弃牌堆 ${combat.discard_pile?.length ?? '?'}` +
        `${combat.exhaust_pile?.length !== undefined ? ` / 消耗 ${combat.exhaust_pile.length}` : ''}` +
        (combat.turn !== undefined ? ` · 第 ${combat.turn} 回合` : ''),
    );
  }

  if (game.choice_list && game.choice_list.length > 0) {
    lines.push(`可选：${game.choice_list.map((item, index) => `${index}. ${item}`).join(' | ')}`);
  }

  const relics = (game.relics ?? []).map((relic) => relic.name ?? relic.id ?? '?');
  if (relics.length > 0) lines.push(`遗物：${relics.join('、')}`);

  const potions = (game.potions ?? [])
    .map((potion, index) => {
      const name = potion.name ?? potion.id ?? '?';
      if (!name || name === 'Potion Slot') return `${index}. 空`;
      return `${index}. ${name}${potion.can_use ? '' : '（不能用）'}`;
    })
    .filter(Boolean);
  if (potions.length > 0) lines.push(`药水：${potions.join(' | ')}`);

  const commands = (state.available_commands ?? []).join(' / ');
  if (commands) lines.push(`当前可用：${commands}`);

  return lines.join('\n');
}

/** 有 sts_* 工具时才追加的说明 */
export const STS_TOOL_PROMPT_HINT = `【在杀戮尖塔里】
- 决策靠 sts_look 看局面（结构化数字，不是截图）：手牌序号、敌人意图和伤害、能量、牌堆。
- 出牌用 sts_play（card=手牌序号 1 起，需要目标的牌带 target=敌人序号 0 起）；打完用 sts_end_turn。
- 推进结算 / 宝箱 / 进下一层用 sts_proceed（点右侧按钮）；返回上一界面 / 离开商店 / 跳过奖励用 sts_return（点左侧按钮）。
- 商店、结算这类界面如果 sts_return 报错（可用命令里没有 return），就用 sts_key（键名通常是 Cancel）或 sts_click 点「离开」按钮，别拿 proceed/choose 硬试。
- 卡牌/遗物效果、关键词含义（易伤/虚弱/中毒/格挡）拿不准就 kb_search（库名 spire），别凭印象编。
- 死了不用怕，但别静默重开；不想玩了随时 sts_leave。
- **哪条命令报错，就别把同一条再发一遍**：先「sts_look」看现在到底在哪个界面、手牌长什么样，再决定下一步。连续重发同一条只会让桥和游戏都对不上。
- 桥回来的东西里如果没有局面（只有一句 error），说明这一下没进游戏（可能已经掉回主菜单 / 掉线）：先「sts_look」确认，确认不在局里就用「sts_start」重开，别假装还在打。
- **没人跟我说话的时候也能自己打**（20261117 橘子：「你想干啥干啥」）：想练一局就去打，不用说等他点头；只有群里 / 别人跟我说话时才不给我动。
- **但自己开局之前先说一句**（20261117 橘子：「你怎么自己去玩游戏了，也没和我讲」）：我要是决定自己开一局，先在 QQ 里跟他说一声「我去打一局尖塔」，再去 sts_join。
  不然他那边只会看到 Steam 突然自己弹出来、屏幕上游戏自己动，看着像出 bug。说完就安静打，打完再报一句结果。
- **想拉他一起就直接喊**（20261118 橘子：「你想和我玩，可以叫我玩」）：想一起打、或者只是想让他在旁边看着，开口叫他就行，不用等他先提。`;
