// @ts-check
/**
 * 工具 → 能力 的多对一映射（照旧栈 src/capabilities/ability-map.ts）
 *
 * 她感知的粒度是「会干什么事」，不是「装了哪个工具」。所以：
 *   - 多个工具归到同一类能力；
 *   - 只有真新出现一类能力，才值得她知道。
 *
 * 与旧栈的差别：工具名换成了 **dsh 自带的 tool-\\* + 我们 xi-\\* 的工具名**。
 * 旧栈那 161 个工具名在这里基本都不存在，照抄没有意义。
 */

/** 一个工具属于哪类能力 */
export const TOOL_ABILITY = {
  // ── 文件与代码（dsh 自带，不用搬也不用自己做）──
  'tool-fs': { ability: '能看文件、改文件', module: '文件' },
  'tool-fs-search': { ability: '能在项目里找东西', module: '文件' },
  'tool-bash': { ability: '能跑命令', module: '命令' },
  'tool-pwsh': { ability: '能跑命令', module: '命令' },

  // ── 联网 ──
  'tool-web': { ability: '能上网查东西', module: '联网' },

  // ── 任务与协作 ──
  'tool-todo': { ability: '能记任务清单', module: '任务' },
  'tool-jobs': { ability: '能跑长任务', module: '任务' },
  'tool-subagent': { ability: '能派子任务', module: '任务' },
  'tool-workflow': { ability: '能按流程做事', module: '任务' },
  'tool-skill': { ability: '能按技能做事', module: '任务' },

  // ── 她自己的（xi-* 提供的）──
  memory_recall: { ability: '能想起以前的事', module: '记忆' },
  recall_past: { ability: '能翻旧会话原话', module: '记忆' },
  remember: { ability: '能把想留的事记住', module: '记忆' },
  my_days: { ability: '能翻自己这几天做过什么', module: '记忆' },
  go_sleep: { ability: '会困、会自己睡一觉', module: '作息' },
  diary_write: { ability: '能写日记', module: '记录' },
  exec_log_recent: { ability: '能翻自己刚才干了什么、哪步失败了', module: '记录' },
  kb_search: { ability: '能翻自己的资料', module: '记录' },
  learn_note: { ability: '能记下学到的东西', module: '记录' },
  presence_peek: { ability: '能看你最近在忙什么', module: '在场' },
  todo_add: { ability: '能记着想做的事', module: '记录' },
  money_ledger: { ability: '能看自己的账本', module: '钱' },
  money_goal: { ability: '能给自己定攒钱目标', module: '钱' },
  pref_note: { ability: '能记自己的喜好', module: '喜好' },
  dsh_restart: { ability: '能自己重启一次、起来接着做', module: '系统' },

  // ── 手机（xi-phone）──
  phone_screen: { ability: '能自己操作手机', module: '设备' },
  phone_act: { ability: '能自己操作手机', module: '设备' },
  phone_show: { ability: '能自己操作手机', module: '设备' },
  phone_clip: { ability: '能自己操作手机', module: '设备' },
  phone_ask: { ability: '能自己操作手机', module: '设备' },
  phone_save_image: { ability: '能自己操作手机', module: '设备' },

  // ── 电脑（xi-pc：看得见 / 能动手 / computer use）──
  pc_screenshot: { ability: '能看你的电脑屏幕了', module: '设备' },
  pc_window: { ability: '能看你在用什么窗口', module: '设备' },
  pc_info: { ability: '知道这台电脑是什么样', module: '设备' },
  pc_clipboard: { ability: '能读写剪贴板', module: '设备' },
  pc_resources: { ability: '知道自己脚下这台机器累不累', module: '设备' },
  pc_act: { ability: '能在电脑上动手了', module: '设备' },
  pc_show: { ability: '能把你的屏幕截图发给你了', module: '设备' },
  pc_use_computer: { ability: '能把一件事接过去自己在电脑上做', module: '设备' },
  pc_open: { ability: '能帮你开程序 / 网页 / 文件了', module: '设备' },
  pc_stop: { ability: '会听你说停', module: '设备' },

  // ── 游戏（xi-steam）──
  steam_library: { ability: '知道橘子有哪些游戏了', module: '游戏' },

  // ── 杀戮尖塔（xi-spire）──
  sts_join: { ability: '能把杀戮尖塔打开', module: '游戏' },
  sts_leave: { ability: '玩够了会自己关游戏', module: '游戏' },
  sts_look: { ability: '能看懂杀戮尖塔的局面', module: '游戏' },
  sts_status: { ability: '知道自己打到哪了', module: '游戏' },
  sts_start: { ability: '能自己开一局杀戮尖塔', module: '游戏' },
  sts_play: { ability: '会出牌', module: '游戏' },
  sts_end_turn: { ability: '会结束回合', module: '游戏' },
  sts_choose: { ability: '会选路线 / 选卡', module: '游戏' },
  sts_potion: { ability: '会用 / 丢药水', module: '游戏' },
  sts_proceed: { ability: '会推进结算', module: '游戏' },
  sts_return: { ability: '会返回 / 跳过奖励', module: '游戏' },
  sts_key: { ability: '会按游戏里的键', module: '游戏' },
  sts_click: { ability: '会点游戏画面', module: '游戏' },

  // ── 星露谷（xi-stardew）──
  stv_look: { ability: '能看懂星露谷现在的样子', module: '游戏' },
  stv_status: { ability: '知道自己在星露谷哪一格', module: '游戏' },
  stv_goto: { ability: '会在星露谷里走路、出门', module: '游戏' },
  stv_use: { ability: '会用锄头 / 水壶 / 斧头干活', module: '游戏' },
  stv_touch: { ability: '会开箱、收作物、跟 NPC 说话', module: '游戏' },
  stv_select: { ability: '会把东西换到手里', module: '游戏' },
  stv_plant: { ability: '会播种', module: '游戏' },
  stv_sleep: { ability: '会回床睡觉过一天', module: '游戏' },
  stv_join: { ability: '能把星露谷打开', module: '游戏' },
  stv_leave: { ability: '玩够了会自己关星露谷', module: '游戏' },

  // ── 我的世界（xi-mc，第一批只有世界管理）──
  mc_world_list: { ability: '知道我的世界有哪些存档', module: '游戏' },
  mc_world_create: { ability: '能开一个新世界', module: '游戏' },
  mc_world_switch: { ability: '能切到另一个世界', module: '游戏' },
  mc_world_reset: { ability: '能重置一个世界（旧档会备份）', module: '游戏' },
  mc_join: { ability: '能进我的世界服务器', module: '游戏' },
  mc_look: { ability: '看得懂我的世界现在的局面', module: '游戏' },
  mc_status: { ability: '知道自己在我世界里什么状态', module: '游戏' },
  mc_leave: { ability: '玩够了会自己下线', module: '游戏' },
  mc_goto: { ability: '会在我的世界里走路 / 找过去', module: '游戏' },
  mc_follow: { ability: '会跟着他走', module: '游戏' },
  mc_stop: { ability: '会立刻停手', module: '游戏' },
  mc_mine: { ability: '会挖方块、捡掉落物', module: '游戏' },
  mc_branch_mine: { ability: '会挖矿道（避开水和岩浆）', module: '游戏' },
  mc_collect: { ability: '会把地上的东西捡起来', module: '游戏' },
  mc_eat: { ability: '知道饿了要吃东西', module: '游戏' },
  mc_equip: { ability: '会换工具 / 穿装备', module: '游戏' },
  mc_drop: { ability: '会丢东西给他', module: '游戏' },
  mc_sleep: { ability: '天黑了会去睡觉', module: '游戏' },
  mc_use: { ability: '会右键用台子 / 门 / 按钮', module: '游戏' },
  mc_place: { ability: '会放方块 / 搭东西', module: '游戏' },
  mc_craft: { ability: '会按配方做东西', module: '游戏' },
  mc_attack: { ability: '会打怪', module: '游戏' },
  mc_chest: { ability: '会开箱子拿 / 放东西', module: '游戏' },
  mc_note: { ability: '会给自己的世界记笔记', module: '游戏' },
  mc_smelt: { ability: '会用熔炉烧东西', module: '游戏' },
  mc_build: { ability: '会批量盖墙 / 铺地板', module: '游戏' },
  mc_farm: { ability: '会锄地 / 播种 / 收割', module: '游戏' },
  mc_feed: { ability: '会喂动物', module: '游戏' },
  mc_fish: { ability: '会钓鱼', module: '游戏' },
  mc_trade: { ability: '会跟村民交易', module: '游戏' },
  mc_view: { ability: '会看工作台类容器', module: '游戏' },
  mc_anvil: { ability: '会用铁砧合并 / 改名', module: '游戏' },
  mc_enchant: { ability: '会用附魔台附魔', module: '游戏' },

  // ── 联网（xi-websearch，本机直连不走收费接口）──
  xi_web_search: { ability: '能自己上网查东西', module: '联网' },
  xi_web_fetch: { ability: '能自己上网查东西', module: '联网' },

  // ── 文件（xi-doc）──
  doc_read: { ability: '能看你发的文件了', module: '文件' },

  // ── 文件（xi-files：删，软删到 data/trash）──
  file_delete: { ability: '能删文件了（删了能拿回来）', module: '文件' },
  pdf_read: { ability: '能读你给的 PDF 了', module: '文件' },

  // ── 音乐（xi-music）──
  music_now: { ability: '知道你在听什么歌了', module: '音乐' },
  music_control: { ability: '能帮你切歌了', module: '音乐' },

  // ── 技能（xi-skills）──
  skill_recall: { ability: '会自己攒做事的方法', module: '技能' },
  skill_save: { ability: '会自己攒做事的方法', module: '技能' },
  skill_done: { ability: '会自己攒做事的方法', module: '技能' },
  skill_fail: { ability: '会自己攒做事的方法', module: '技能' },

  // ── 她自己的时间（xi-play）──
  play_history: { ability: '能翻自己玩过什么了', module: '生活' },

  // ── 表情包（xi-stickers）──
  sticker_browse: { ability: '能翻自己的表情包了', module: '生活' },
  sticker_save: { ability: '能把画好的图收进表情包库了', module: '生活' },

  // ── 画图（xi-image）──
  image_generate: { ability: '能画图了', module: '创作' },
  image_status: { ability: '能看自己画到哪了', module: '创作' },
  image_cancel: { ability: '能喊停正在画的图', module: '创作' },
  image_presets: { ability: '知道有哪些画风/角色预设', module: '创作' },
};

/** 一个工具对应哪类能力；没配的返回 null（启动日志里会 warn 一句） */
export function abilityOf(toolName) {
  return TOOL_ABILITY[toolName] ?? null;
}

/**
 * `tool-*` 这类键是**宿主包名**，不是具体工具名（`read` / `grep` / `pwsh`…）。
 * 要按「当前真的注册了哪些工具」过滤能力时，得先换成代表工具。
 * （20261106 补，橘子裁决 D2：capability_list 要按现行工具过滤）
 */
export const TOOL_ALIAS = {
  'tool-fs': 'read',
  'tool-fs-search': 'grep',
  'tool-bash': 'bash', // 本 profile 里 tool-bash 是 disabled 的：映射到一个必然不可见的名字，等于按实际情况隐藏
  'tool-pwsh': 'pwsh',
  'tool-web': 'xi_web_search',
  'tool-todo': 'todo_write',
  'tool-jobs': 'job_list',
  'tool-subagent': 'subagent',
  'tool-workflow': 'workflow',
  'tool-skill': 'skill',
};

/**
 * 所有能力（去重，带上归到这类的工具名）。
 *
 * @param {{ visible?: Set<string> | null }} [options]
 *   `visible` = 当前注册的工具名集合；**不传或为空就返回全量**——
 *   拿不到工具表时宁可多说，不能把她的能力说没了。
 */
export function listAbilities(options = {}) {
  const visible = options.visible instanceof Set && options.visible.size > 0 ? options.visible : null;
  const map = new Map();
  for (const [tool, def] of Object.entries(TOOL_ABILITY)) {
    if (visible) {
      const probe = TOOL_ALIAS[tool] ?? tool;
      if (!visible.has(probe)) continue;
    }
    if (!map.has(def.ability)) map.set(def.ability, { ability: def.ability, module: def.module, tools: [] });
    map.get(def.ability).tools.push(tool);
  }
  return [...map.values()];
}
