// @ts-check
/**
 * 星露谷状态 → 她好读的文本（等价搬自旧栈 `src/stardew/tools.ts` 的渲染部分）
 *
 * 两条口径：
 *   - **不编数据**：mod 没给的字段一个字都不出现；
 *   - **过期快照先说明**：超过 30 秒没更新，先报「这是 N 秒前的」，不冒充现状。
 */

const INVENTORY_SHOWN = 12;
const NEARBY_SHOWN = 20;

const KIND_LABEL = {
  crop: '作物',
  machine: '机器',
  object: '东西',
  npc: '人',
  soil: '耕地',
};

function exitsText(state) {
  const exits = state.exits ?? [];
  if (exits.length === 0) return '';
  const list = exits.map((item) => `→${item.location} (${item.x},${item.y})`).join('、');
  return `出去的门：${list}（走到那格游戏自己切图，切过去再发 goto）`;
}

function staminaText(state) {
  const player = state.player;
  if (!player || typeof player.stamina !== 'number') return '';
  const max = typeof player.maxStamina === 'number' ? `/${player.maxStamina}` : '';
  return `体力 ${Math.round(player.stamina)}${max}`;
}

function heldText(state) {
  const held = state.held;
  if (!held) return '';
  const name = String(held.name).trim();
  const slot = `第 ${held.slot + 1} 格`;
  return name ? `手里：${name}（${slot}）` : `手里：空着（${slot}）`;
}

function walkingText(state) {
  const walking = state.walking;
  if (!walking) return '';
  return `正在走向 (${walking.x},${walking.y})（还剩 ${walking.steps} 步）——上面的坐标是路上，不是终点`;
}

function sameLocationName(actual, wanted) {
  const a = String(actual).trim().toLowerCase();
  const b = String(wanted).trim().toLowerCase();
  return a === b || a.startsWith(`${b}_`) || b.startsWith(`${a}_`);
}

function standingText(state) {
  const standing = state.standing;
  if (!standing) return '';

  const what = standing.tile || '空地';
  const bits = [];
  if (standing.crop) bits.push(`种着${standing.crop}（不能种）`);
  else if (standing.tilled) bits.push('已经是耕地，能种');
  else if (standing.diggable) bits.push('能锄，但还不是耕地');
  else bits.push('不能锄（不是可耕地）');
  if (standing.watered) bits.push('浇过水');

  return `脚下 (${standing.x},${standing.y})：${what}，${bits.join('，')}`;
}

function nearbySorted(state) {
  const items = state.nearby ?? [];
  const player = state.player;
  if (!player) return items;
  const distance = (item) => Math.max(Math.abs(item.x - player.tileX), Math.abs(item.y - player.tileY));
  return [...items].sort((a, b) => distance(a) - distance(b));
}

function inventoryText(state) {
  const items = state.inventory ?? [];
  if (items.length === 0) return '';
  const shown = items
    .slice(0, INVENTORY_SHOWN)
    .map((item) => (item.count > 1 ? `${item.name}×${item.count}` : item.name))
    .join('、');
  const rest = items.length > INVENTORY_SHOWN ? `（还有 ${items.length - INVENTORY_SHOWN} 格没列）` : '';
  return `背包：${shown}${rest}`;
}

function nearbyText(state) {
  const nearby = nearbySorted(state);
  if (nearby.length === 0) return '附近：没什么值得动的';

  const player = state.player;
  const tileDistance = (item) =>
    player ? Math.max(Math.abs(item.x - player.tileX), Math.abs(item.y - player.tileY)) : null;

  const groups = new Map();
  for (const item of nearby.slice(0, NEARBY_SHOWN)) {
    const away = tileDistance(item);
    const parts = [`${item.name} (${item.x},${item.y})`];
    if (away !== null) parts.push(`距${away}格`);
    if (item.extra) parts.push(item.extra);
    const label = parts.join(' ');
    const bucket = groups.get(item.kind) ?? [];
    bucket.push(label);
    groups.set(item.kind, bucket);
  }

  const lines = [...groups.entries()].map(([kind, items]) => `  ${KIND_LABEL[kind] ?? kind}：${items.join('、')}`);
  const rest = nearby.length > NEARBY_SHOWN ? `\n  （还有 ${nearby.length - NEARBY_SHOWN} 样更远的没列）` : '';
  return `附近：\n${lines.join('\n')}${rest}`;
}

const STALE_MS = 30_000;

function staleText(state, now) {
  const age = now - state.at;
  if (!Number.isFinite(age) || age <= STALE_MS) return '';
  return `⚠ 这是 ${Math.round(age / 1000)} 秒前的快照（桥可能断了），下面的位置和时间都可能是旧的。`;
}

/**
 * 结构化快照（她的「眼睛」）
 * @param {any} state
 * @param {any[]} [chats]
 * @param {number} [now]
 */
export function renderLook(state, chats = [], now = Date.now()) {
  if (!state) {
    return '没连上游戏：找不到状态文件（mod 可能没加载，或者游戏没开）。';
  }

  const lines = [];
  const stale = staleText(state, now);
  if (stale) lines.push(stale);
  const time = state.time;
  const player = state.player;

  const when = time ? `${time.season} ${time.day} 日 ${time.clock}` : '';
  const where = player?.location ? `·${player.location}` : '';
  if (when || where) lines.push(`【${when}${where}】`);

  const pos = player ? `你站在 (${player.tileX}, ${player.tileY})` : '';
  const money = player && typeof player.money === 'number' ? `${Math.round(player.money)} 金` : '';
  const facts = [pos, staminaText(state), money].filter(Boolean).join('，');
  if (facts) lines.push(facts);

  if (!state.actionable && state.menu) {
    lines.push(`现在动不了手（${state.menu} 挡着）。`);
  }

  const held = heldText(state);
  if (held) lines.push(held);

  const standing = standingText(state);
  if (standing) lines.push(standing);

  const walking = walkingText(state);
  if (walking) lines.push(walking);

  const inventory = inventoryText(state);
  if (inventory) lines.push(inventory);

  const exits = exitsText(state);
  if (exits) lines.push(exits);

  lines.push(nearbyText(state));

  if (chats.length > 0) {
    const spoken = chats
      .map((line) => {
        const clock = new Date(line.at).toTimeString().slice(0, 5);
        return line.from === '?' ? `  [${clock}] ${line.text}` : `  [${clock}] ${line.from}：${line.text}`;
      })
      .join('\n');
    lines.push(`刚有人说话：\n${spoken}`);
  }

  return lines.join('\n');
}

/** 一句话短状态 @param {any} state @param {number} [now] */
export function renderStatus(state, now = Date.now()) {
  if (!state) return '没连上游戏。';
  if (!state.inGame) return '在标题界面，还没读档。';

  const stale = staleText(state, now);

  const parts = [];
  if (state.time) parts.push(`${state.time.season} ${state.time.day} 日 ${state.time.clock}`);
  if (state.player) {
    parts.push(`${state.player.location} (${state.player.tileX},${state.player.tileY})`);
  }
  const stamina = staminaText(state);
  if (stamina) parts.push(stamina);
  const held = heldText(state);
  if (held) parts.push(held);
  if (state.player && typeof state.player.money === 'number') {
    parts.push(`${Math.round(state.player.money)} 金`);
  }
  if (!state.actionable && state.menu) parts.push(`被 ${state.menu} 挡着`);
  if (state.walking) parts.push(`正走向 (${state.walking.x},${state.walking.y})`);
  const nearbyCount = state.nearby?.length ?? 0;
  if (nearbyCount > 0) parts.push(`附近 ${nearbyCount} 样`);

  const body = parts.join('，') || '在游戏里，但什么都没读到。';
  return stale ? `${stale} ${body}` : body;
}

/**
 * 等 goto 真的走到
 * @param {any} bridge
 * @param {{x:number,y:number,location?:string}} goal
 * @param {number} waitMs
 */
export async function waitForArrival(bridge, goal, waitMs) {
  const deadline = Date.now() + Math.max(500, Number(waitMs) || 15_000);
  let last = null;

  while (Date.now() < deadline) {
    const state = await bridge.read().catch(() => null);
    if (state) last = state;

    const player = state?.player;
    if (player) {
      const arrived = goal.location
        ? sameLocationName(player.location, goal.location)
        : player.tileX === goal.x && player.tileY === goal.y && !state?.walking;
      if (arrived) {
        return goal.location
          ? `到「${goal.location}」了：(${player.tileX},${player.tileY})`
          : `到了 (${goal.x},${goal.y})`;
      }
    }
    await new Promise((done) => setTimeout(done, 200));
  }

  const player = last?.player;
  const where = player
    ? `现在在 (${player.tileX},${player.tileY})${player.location ? `·${player.location}` : ''}`
    : '现在读不到位置';
  const walking = last?.walking;
  const tail = walking
    ? `，还在往 (${walking.x},${walking.y}) 走（还剩 ${walking.steps} 步）——再等一会儿，别重发 goto`
    : '，已经没在走了（被挡住 / 走不过去）——换个格子，要出门就带 location';
  return `还没走到 (${goal.x},${goal.y})：${where}${tail}`;
}