// @ts-check
/**
 * 我的世界：身体（小脑）——等价搬自旧栈 `src/minecraft/session.ts` 的连接与快照部分
 *
 * 她负责「想干什么」；这里只负责「身体」：
 *   - 维持 mineflayer 连接与断线重连
 *   - 采集世界快照（坐标 / 血量 / 背包 / 附近玩家与实体 / 有意义方块 / 光照）
 *   - 事件环形缓冲（被打、谁说话、谁进来、死了）
 *
 * 不思考、不写记忆、不调模型；所有决策都在主 agent 那一轮里。
 * 寻路插件留给动作层（`actions`）那一批，这里不装。
 */
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';

/** 敌对生物：只按名字认，不卡 `entity.type`（版本会变） */
export const HOSTILE_RE =
  /zombie|skeleton|creeper|spider|enderman|witch|slime|pillager|drowned|husk|stray|phantom|blaze|silverfish/;

const HOSTILE_NEARBY_RADIUS = 16;
const SCAN_MIN = 4;
const SCAN_MAX = 32;

/** 捡到稀罕东西开心的冷却：10 分钟只算一次 */
const TREASURE_COOLDOWN_MS = 10 * 60_000;

/** 稀有物品 → 人话（只列真稀罕的，木头石头不算） */
export const TREASURE_LABEL = {
  diamond: '钻石',
  diamond_block: '钻石块',
  emerald: '绿宝石',
  emerald_block: '绿宝石块',
  ancient_debris: '远古残骸',
  netherite_ingot: '下界合金锭',
  netherite_scrap: '下界合金碎片',
  gold_ingot: '金锭',
  golden_apple: '金苹果',
  enchanted_golden_apple: '附魔金苹果',
  elytra: '鞘翅',
  totem_of_undying: '不死图腾',
  nether_star: '下界之星',
  shulker_shell: '潜影壳',
  amethyst_shard: '紫水晶碎片',
};

function scanRadiusOf(value) {
  return Math.min(SCAN_MAX, Math.max(SCAN_MIN, Number(value) || SCAN_MIN));
}

function isInterestingBlock(name) {
  if (name.endsWith('_log') || name.endsWith('_ore') || name.endsWith('_leaves')) return true;
  return (
    name === 'crafting_table' ||
    name === 'furnace' ||
    name === 'chest' ||
    name === 'barrel' ||
    name === 'water' ||
    name === 'lava' ||
    name === 'sand' ||
    name === 'gravel' ||
    name === 'cobblestone' ||
    name === 'stone' ||
    name === 'dirt' ||
    name === 'grass_block'
  );
}

function fixed(value, digits = 1) {
  return Number.isFinite(value) ? value.toFixed(digits) : '?';
}

function coords(position) {
  return `${fixed(position.x)}, ${fixed(position.y)}, ${fixed(position.z)}`;
}

function reasonText(reason) {
  if (typeof reason === 'string') return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

export class McSession {
  /**
   * @param {{cfg:any, logger:any, createBot:(opts:any)=>Promise<any>, emitImpact?:(score:number, detail:string)=>void, noteExperience?:(entry:any)=>void, now?:()=>number}} options
   */
  constructor(options) {
    this.cfg = options.cfg;
    this.logger = options.logger;
    this.createBot = options.createBot;
    this.emitImpact = options.emitImpact;
    /** 经历层的落笔口：没接上就是 undefined，那就什么都不记 */
    this.noteExperience = options.noteExperience;
    this.now = options.now ?? Date.now;
    this.bot = null;
    this.wanted = false;
    this.connecting = null;
    this.reconnectAttempts = 0;
    /** @type {{at:number,kind:string,text:string}[]} */
    this.events = [];
    this.lastError = null;
    this.lastTreasureAt = 0;
    /** 橘子在游戏里说话（只认 ownerPlayer）；连玩循环用 */
    this.onOwnerChat = null;
  }

  get connected() {
    return this.bot !== null && this.bot.entity !== undefined;
  }

  get body() {
    return this.connected ? this.bot : null;
  }

  /** 急停标记 `data/MC_STOP` 是否存在 */
  async stopRequested() {
    try {
      await access(resolve(String(this.cfg.stopFile)));
      return true;
    } catch {
      return false;
    }
  }

  /** 上线；已经在游戏里就直接返回 */
  async connect(overrides) {
    if (this.connected) return;
    if (this.connecting) return this.connecting;

    if (await this.stopRequested()) {
      throw new Error(`急停标记还在（${this.cfg.stopFile}），删掉再让我上号。`);
    }

    this.connecting = this.doConnect(overrides).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async doConnect(overrides) {
    const host = overrides?.host ?? this.cfg.host;
    const port = overrides?.port ?? this.cfg.port;
    const username = overrides?.username ?? this.cfg.username;
    const version = overrides?.version ?? this.cfg.version;

    this.wanted = true;
    this.lastError = null;
    this.logger?.info?.(`[MC] 连接 ${host}:${port}（${username}，${this.cfg.auth}）`);

    const bot = await this.createBot({
      host,
      port,
      username,
      auth: this.cfg.auth,
      ...(version ? { version } : {}),
      hideErrors: false,
      physicsEnabled: true,
    });
    this.bot = bot;
    this.attach(bot);

    await new Promise((settle, fail) => {
      const timer = setTimeout(() => {
        cleanup();
        this.lastError = `${Math.round(Number(this.cfg.connectTimeoutMs) / 1_000)} 秒内没进世界`;
        fail(new Error(`${this.lastError}（端口通了但没登录成功，检查版本 / online-mode）`));
      }, Number(this.cfg.connectTimeoutMs));

      const cleanup = () => {
        clearTimeout(timer);
        bot.removeListener?.('spawn', onSpawn);
        bot.removeListener?.('error', onError);
        bot.removeListener?.('end', onEnd);
      };

      const onSpawn = () => {
        cleanup();
        settle(undefined);
      };
      const onError = (error) => {
        cleanup();
        this.lastError = error.message;
        fail(new Error(`连接出错：${error.message}`));
      };
      const onEnd = (reason) => {
        cleanup();
        fail(new Error(`连接被关闭：${reasonText(reason) || '没给原因'}`));
      };

      bot.once('spawn', onSpawn);
      bot.once('error', onError);
      bot.once('end', onEnd);
    }).catch((error) => {
      try {
        bot.quit?.('connect failed');
      } catch {
        // 已经断了
      }
      this.bot = null;
      this.wanted = false;
      throw error;
    });

    this.reconnectAttempts = 0;
    this.push('system', `我上线了（${coords(bot.entity.position)}）`);
    this.logger?.info?.(`[MC] 已进入世界：${bot.version} ${bot.game?.dimension} ${coords(bot.entity.position)}`);
  }

  /** 事件监听：全都只记「发生了什么」，判断留给主 agent */
  attach(bot) {
    bot.on('chat', (username, message) => {
      if (username === bot.username) return;
      this.push('chat', `${username}：${message}`);

      const owner = String(this.cfg.ownerPlayer ?? '').trim();
      if (owner && String(username).toLowerCase() === owner.toLowerCase()) {
        try {
          this.onOwnerChat?.(username, message);
        } catch (error) {
          this.logger?.warn?.(`[MC] 即时唤醒回调出错：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    });

    bot.on('entityHurt', (entity) => {
      if (entity === undefined) return;
      if (bot.entity !== undefined && entity.id === bot.entity.id) this.push('hurt', '我被打了一下');
    });

    bot.on('death', () => {
      const position = bot.entity?.position;
      const detail = position ? `我死了（${coords(position)}）` : '我死了';
      this.push('death', detail);
      // 死了当然难受；只影响情绪价，不写记忆
      this.emitImpact?.(-1, `我的世界：${detail}`);
    });

    /*
     * 捡到稀罕东西会开心；只认稀有物品，10 分钟只算一次——
     * 一口气挖 20 个钻石只该开心一次。
     */
    bot.on('playerCollect', (collector, collected) => {
      if (collector?.id !== bot.entity?.id) return;

      const itemId = collected?.metadata?.[8];
      if (typeof itemId !== 'number') return;

      const name = bot.registry?.items?.[itemId]?.name;
      if (!name) return;

      const label = TREASURE_LABEL[name];
      if (!label) return;

      const now = this.now();
      if (this.lastTreasureAt && now - this.lastTreasureAt < TREASURE_COOLDOWN_MS) return;
      this.lastTreasureAt = now;

      this.push('system', `我捡到了${label}`);
      this.emitImpact?.(1, `我的世界：捡到${label}`);
    });

    bot.on('playerJoined', (player) => {
      if (player.username === bot.username) return;
      this.push('join', `${player.username} 进来了`);
    });
    bot.on('playerLeft', (player) => {
      this.push('leave', `${player.username} 走了`);
    });
    bot.on('kicked', (reason) => {
      const text = reasonText(reason);
      this.lastError = `被踢出：${text}`;
      this.push('system', this.lastError);
      this.logger?.warn?.(`[MC] 被踢出：${text}`);
    });
    bot.on('error', (error) => {
      this.lastError = error.message;
      this.logger?.warn?.(`[MC] 连接出错：${error.message}`);
    });
    bot.on('end', (reason) => {
      this.bot = null;
      if (this.wanted) {
        this.lastError = `断线：${reasonText(reason) || '没给原因'}`;
        this.push('system', this.lastError);
        this.scheduleReconnect();
      }
    });
  }

  /** 断线重连：次数用尽就老实停下，不无限重试 */
  scheduleReconnect() {
    if (!this.wanted) return;
    if (this.reconnectAttempts >= Number(this.cfg.reconnectMax)) {
      this.wanted = false;
      this.logger?.warn?.(`[MC] 连了 ${this.reconnectAttempts} 次都没回来，先不试了`);
      this.push('system', '我掉线了，重连几次也没回去');
      return;
    }

    this.reconnectAttempts += 1;
    const delayMs = 5_000 * this.reconnectAttempts;
    this.logger?.info?.(`[MC] ${Math.round(delayMs / 1_000)} 秒后重连（第 ${this.reconnectAttempts} 次）`);

    setTimeout(() => {
      if (!this.wanted) return;
      void this.doConnect().catch((error) => {
        this.logger?.warn?.(`[MC] 重连失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }, delayMs);
  }

  /** 下线：她自己决定要走，就不再自动重连 */
  async disconnect(reason = 'leave') {
    this.wanted = false;
    this.reconnectAttempts = 0;
    const bot = this.bot;
    this.bot = null;
    if (!bot) return;
    try {
      bot.quit?.(reason);
    } catch {
      // 已经断了
    }
    this.push('system', '我下线了');
    this.logger?.info?.('[MC] 已下线');
  }

  async stop() {
    await this.disconnect('shutdown');
  }

  /** 事件环形缓冲：只留最近 N 条 */
  push(kind, text) {
    this.events.push({ at: this.now(), kind, text });
    const max = Math.max(5, Number(this.cfg.eventBuffer) || 40);
    if (this.events.length > max) this.events.splice(0, this.events.length - max);

    /*
     * 有结果的事顺手记进经历层（20261106 补）：她以后翻「前几天玩 MC 干了什么」才翻得到。
     * 只挑「死 / 上下线 / 捡到东西」——受伤、聊天、别人进进出出太碎，记了就是流水账。
     * 记不上（经历层没接）就静默跳过，绝不影响进世界。
     */
    if (typeof this.noteExperience !== 'function') return;
    const WORTH_SYSTEM = ['我上线了', '我下线了', '我掉线了', '我捡到了'];
    const worth = kind === 'death' || (kind === 'system' && WORTH_SYSTEM.some((p) => String(text).startsWith(p)));
    if (!worth) return;
    try {
      this.noteExperience({ kind: 'mc', title: String(text), source: 'mc' });
    } catch {
      /* 记经历失败不影响玩 */
    }
  }

  /** 一行现状：不扫方块，只读本地已有数据 */
  brief() {
    const bot = this.bot;
    if (!bot || bot.entity === undefined) return null;

    const position = bot.entity.position;
    const timeOfDay = typeof bot.time?.timeOfDay === 'number' ? bot.time.timeOfDay : null;
    const timeLabel = timeOfDay === null ? '' : timeOfDay < 13_000 ? '白天' : timeOfDay < 23_000 ? '夜晚' : '清晨';

    const parts = [
      `${bot.game?.dimension || '世界里'} ${position.x.toFixed(0)}, ${position.y.toFixed(0)}, ${position.z.toFixed(0)}`,
      `血 ${typeof bot.health === 'number' ? Math.round(bot.health) : '?'}/20`,
    ];
    if (typeof bot.food === 'number') parts.push(`饿 ${Math.round(bot.food)}/20`);
    if (timeLabel) parts.push(timeLabel);
    const underBlock = bot.blockAt(position.offset(0, -1, 0));
    if (underBlock) parts.push(`脚踩 ${underBlock.name}`);

    const recent = this.events
      .slice(-3)
      .map((event) => event.text)
      .filter(Boolean);
    return recent.length > 0 ? `${parts.join('，')}\n刚才：${recent.join('；')}` : parts.join('，');
  }

  /** 主动跟服务端要一份完整背包快照；返回 false = 没拿到真值 */
  async refreshInventory(timeoutMs = 800) {
    const bot = this.bot;
    if (!bot) return false;
    const sync = bot._syncWindow;
    if (typeof sync !== 'function') return false;
    try {
      const done = sync.call(bot, bot.inventory).then(
        () => true,
        () => false,
      );
      return await Promise.race([
        done,
        new Promise((resolvePromise) => {
          setTimeout(() => resolvePromise(false), timeoutMs);
        }),
      ]);
    } catch {
      return false;
    }
  }

  /** 世界快照（同步：所有数据都在本地内存里） */
  snapshot() {
    const bot = this.bot;
    const empty = {
      connected: false,
      version: '',
      position: null,
      dimension: '',
      health: null,
      food: null,
      level: null,
      timeOfDay: '',
      under: '',
      light: null,
      skyLight: null,
      hostilesNearby: 0,
      inventory: [],
      players: [],
      entities: [],
      blocks: [],
      events: this.events.slice(-12),
      lastError: this.lastError,
    };

    if (!bot || bot.entity === undefined) return empty;

    const position = bot.entity.position;
    const radius = scanRadiusOf(this.cfg.scanRadius);

    const health = typeof bot.health === 'number' ? bot.health : null;
    const food = typeof bot.food === 'number' ? bot.food : null;
    const level = typeof bot.experience?.level === 'number' ? bot.experience.level : null;

    const timeOfDay = typeof bot.time?.timeOfDay === 'number' ? bot.time.timeOfDay : null;
    const timeLabel =
      timeOfDay === null ? '不清楚' : timeOfDay < 13_000 ? '白天' : timeOfDay < 23_000 ? '夜晚' : '清晨';

    const underBlock = bot.blockAt(position.offset(0, -1, 0));
    const hereBlock = bot.blockAt(position);
    const light = typeof hereBlock?.light === 'number' ? hereBlock.light : null;
    const skyLight = typeof hereBlock?.skyLight === 'number' ? hereBlock.skyLight : null;

    /*
     * 20261117 真机（橘子：「你就用原木做 1 份木板」）：这里原来 `.slice(0, 12)` 只取前 12 条物品，
     * 而背包里同一物品常常分成好几堆（spruce_planks 4 + 4、spruce_log 64+64+51…），
     * 前 12 条一截，木板看着只有 4 个、原木看着只有 3×64 —— 她自己以为「合成了但没进背包」，
     * 其实是被这份截断骗了。改成按名字聚合、全部列出（最多 36 格 + 副手，条目不会爆炸）。
     */
    const bagCounts = new Map();
    for (const item of bot.inventory?.items?.() ?? []) {
      bagCounts.set(item.name, (bagCounts.get(item.name) ?? 0) + item.count);
    }
    const inventory = [...bagCounts].map(([name, count]) => ({ name, count }));

    const players = Object.values(bot.players ?? {})
      .filter((player) => player.username !== bot.username)
      .map((player) => ({
        name: player.username,
        distance: player.entity ? player.entity.position.distanceTo(position) : -1,
      }))
      .filter((player) => player.distance >= 0 && player.distance <= radius)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 8);

    const entityRows = Object.values(bot.entities ?? {})
      .filter((entity) => entity.id !== bot.entity?.id)
      .map((entity) => ({
        name: entity.name ?? entity.type ?? 'unknown',
        distance: entity.position.distanceTo(position),
        hostile: HOSTILE_RE.test(entity.name ?? ''),
      }))
      .filter((entity) => entity.distance <= radius);

    const hostilesNearby = entityRows.filter(
      (entity) => entity.hostile && entity.distance <= HOSTILE_NEARBY_RADIUS,
    ).length;

    const entities = entityRows
      .sort((a, b) => (a.hostile === b.hostile ? a.distance - b.distance : a.hostile ? -1 : 1))
      .slice(0, 8)
      .map(({ name, distance }) => ({ name, distance }));

    const counts = new Map();
    try {
      const found = bot.findBlocks({
        matching: (block) => isInterestingBlock(block.name),
        maxDistance: radius,
        count: 120,
      });
      for (const point of found) {
        const block = bot.blockAt(point);
        if (!block) continue;
        counts.set(block.name, (counts.get(block.name) ?? 0) + 1);
      }
    } catch {
      // 区块没加载完就先不统计
    }
    const blocks = [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    return {
      connected: true,
      version: bot.version ?? '',
      position: { x: position.x, y: position.y, z: position.z },
      dimension: bot.game?.dimension ?? '',
      health,
      food,
      level,
      timeOfDay: timeLabel,
      under: underBlock ? underBlock.name : '',
      light,
      skyLight,
      hostilesNearby,
      inventory,
      players,
      entities,
      blocks,
      events: this.events.slice(-12),
      lastError: this.lastError,
    };
  }
}

/** 光照一行事实（插不插灯由她判断） */
function describeLight(snapshot) {
  if (snapshot.light === null) return '';
  const parts = [`方块光 ${snapshot.light}`];
  if (snapshot.skyLight !== null) parts.push(`天空光 ${snapshot.skyLight}`);

  const openSky = (snapshot.skyLight ?? 0) >= 15;
  const daylight = snapshot.timeOfDay === '白天';
  let note;
  if (snapshot.light > 0) note = '有光源照到这一格，不会刷怪';
  else if (!daylight) note = openSky ? '天不亮，露天的这一格会刷怪' : '头顶挡着又没光，会刷怪';
  else note = openSky ? '露天白天，不算暗' : '头顶挡着又没光，白天一样刷怪';
  return `这里的光照：${parts.join('、')}——${note}`;
}

/** 把快照说成人话（`mc_look` 的返回体；几百 token，不塞原始 JSON） */
export function formatSnapshot(snapshot) {
  if (!snapshot.connected) {
    return `我现在不在游戏里。${snapshot.lastError ? `上次的问题：${snapshot.lastError}` : ''}`;
  }

  const lines = [];
  const where = snapshot.position ? coords(snapshot.position) : '?';
  lines.push(`我在 ${snapshot.dimension}（${snapshot.version}），坐标 ${where}，现在是${snapshot.timeOfDay}`);

  const vitals = [`血量 ${snapshot.health ?? '?'}/20`, `饥饿 ${snapshot.food ?? '?'}/20`];
  if (snapshot.level !== null) vitals.push(`等级 ${snapshot.level}`);
  if (snapshot.under) vitals.push(`脚踩 ${snapshot.under}`);
  lines.push(vitals.join('，'));

  const lightLine = describeLight(snapshot);
  if (lightLine) lines.push(lightLine);
  lines.push(
    snapshot.hostilesNearby > 0 ? `16 格内的敌对生物：${snapshot.hostilesNearby} 个` : '16 格内没有敌对生物',
  );

  lines.push(
    snapshot.inventory.length > 0
      ? `背包：${snapshot.inventory.map((item) => `${item.name}x${item.count}`).join('、')}`
      : '背包：空',
  );

  lines.push(
    snapshot.players.length > 0
      ? `附近的人：${snapshot.players.map((item) => `${item.name}（${fixed(item.distance)} 格）`).join('、')}`
      : '附近没有别人',
  );

  if (snapshot.entities.length > 0) {
    lines.push(`附近的生物：${snapshot.entities.map((item) => `${item.name}（${fixed(item.distance)} 格）`).join('、')}`);
  }

  if (snapshot.blocks.length > 0) {
    lines.push(`周围看得见的：${snapshot.blocks.map((item) => `${item.name}x${item.count}`).join('、')}`);
  }

  if (snapshot.events.length > 0) {
    lines.push('刚才发生的事：');
    for (const event of snapshot.events) {
      lines.push(`- ${new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false })} ${event.text}`);
    }
  }

  if (snapshot.lastError) lines.push(`（最近一次问题：${snapshot.lastError}）`);

  return lines.join('\n');
}