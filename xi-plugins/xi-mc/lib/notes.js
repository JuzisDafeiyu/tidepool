// @ts-check
/**
 * 我的世界：世界笔记（等价搬自旧栈 `src/minecraft/notes.ts`）
 *
 * 按存档分开记：目标 / 家 / 地标 / 自己放的台子 / 里程碑 / 每次会话摘要。
 * 落 `data/minecraft/notes/<世界名>.json`，纯本地文件，不进数据库。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

/** 值得记坐标的功能方块：放下去就是为了以后回来用 */
export const STATION_BLOCKS = new Set([
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'campfire',
  'soul_campfire',
  'chest',
  'trapped_chest',
  'barrel',
  'shulker_box',
  'ender_chest',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'enchanting_table',
  'smithing_table',
  'stonecutter',
  'grindstone',
  'loom',
  'cartography_table',
  'fletching_table',
  'brewing_stand',
]);

const STATION_LABEL = {
  crafting_table: '工作台',
  furnace: '熔炉',
  blast_furnace: '高炉',
  smoker: '烟熏炉',
  campfire: '营火',
  soul_campfire: '灵魂营火',
  chest: '箱子',
  trapped_chest: '陷阱箱',
  barrel: '木桶',
  shulker_box: '潜影盒',
  ender_chest: '末影箱',
  anvil: '铁砧',
  chipped_anvil: '开裂的铁砧',
  damaged_anvil: '损坏的铁砧',
  enchanting_table: '附魔台',
  smithing_table: '锻造台',
  stonecutter: '切石机',
  grindstone: '砂轮',
  loom: '织布机',
  cartography_table: '制图台',
  fletching_table: '制箭台',
  brewing_stand: '酿造台',
};

const STATIONS_MAX = 60;

function blank(world) {
  return {
    world,
    goals: [],
    home: null,
    marks: [],
    stations: [],
    milestones: [],
    sessions: [],
    interrupted: null,
  };
}

function isStation(value) {
  return (
    value &&
    typeof value === 'object' &&
    typeof value.block === 'string' &&
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.z)
  );
}

export class McNotes {
  /**
   * @param {{dir:string, logger?:any, sessionsMax?:number}} options
   */
  constructor(options) {
    this.options = options;
  }

  path(world) {
    const safe = String(world).replace(/[^\w.-]+/g, '_') || 'default';
    return resolve(join(this.options.dir, `${safe}.json`));
  }

  async load(world) {
    const file = this.path(world);
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      return {
        world,
        goals: Array.isArray(parsed.goals) ? parsed.goals.slice(0, 20) : [],
        home: parsed.home ?? null,
        marks: Array.isArray(parsed.marks) ? parsed.marks.slice(0, 40) : [],
        stations: Array.isArray(parsed.stations)
          ? parsed.stations.filter(isStation).slice(-STATIONS_MAX)
          : [],
        milestones: Array.isArray(parsed.milestones) ? parsed.milestones.slice(0, 60) : [],
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        interrupted: parsed.interrupted ?? null,
      };
    } catch {
      // 没写过 / 读坏了都当新的，不报错
      return blank(world);
    }
  }

  async save(note) {
    const file = this.path(note.world);
    await mkdir(dirname(file), { recursive: true });
    const max = Math.max(10, Number(this.options.sessionsMax) || 30);
    const data = {
      ...note,
      stations: note.stations.slice(-STATIONS_MAX),
      sessions: note.sessions.slice(-max),
    };
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    await rename(temp, file);
  }

  shouldRemember(block) {
    return STATION_BLOCKS.has(block);
  }

  /** 同一坐标只留一条 */
  rememberStation(note, block, at) {
    const kept = note.stations.filter(
      (station) => !(station.x === at.x && station.y === at.y && station.z === at.z),
    );
    kept.push({ block, x: at.x, y: at.y, z: at.z, at: new Date().toISOString() });
    note.stations = kept.slice(-STATIONS_MAX);
  }

  /** 那条记录已经不对了：按坐标删掉，返回有没有删到 */
  forgetStation(note, at) {
    const before = note.stations.length;
    note.stations = note.stations.filter(
      (station) => !(station.x === at.x && station.y === at.y && station.z === at.z),
    );
    return note.stations.length !== before;
  }

  /** 记忆里最近的、指定种类的台子 */
  nearestStation(note, blocks, from, maxDistance) {
    let best = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const station of note.stations) {
      if (!blocks.includes(station.block)) continue;
      const distance = Math.hypot(station.x - from.x, station.y - from.y, station.z - from.z);
      if (distance > maxDistance || distance >= bestDistance) continue;
      best = station;
      bestDistance = distance;
    }
    return best;
  }

  label(block) {
    return STATION_LABEL[block] ?? block;
  }

  /** 说成人话，塞进 `mc_look` */
  brief(note) {
    const lines = [];
    if (note.goals.length > 0) lines.push(`我自己定的目标：${note.goals.join('；')}`);
    if (note.home) lines.push(`家在建 ${note.home.x}, ${note.home.y}, ${note.home.z}`);
    if (note.marks.length > 0) {
      lines.push(
        `记下的地方：${note.marks.map((mark) => `${mark.name}(${mark.x},${mark.y},${mark.z})`).join('、')}`,
      );
    }
    if (note.stations.length > 0) {
      lines.push(
        `我自己放的台子：${note.stations
          .slice(-8)
          .map((station) => `${this.label(station.block)}(${station.x},${station.y},${station.z})`)
          .join('、')}`,
      );
    }
    if (note.milestones.length > 0) lines.push(`已经做到的：${note.milestones.slice(-5).join('；')}`);
    if (note.interrupted) {
      lines.push(
        `上次停在这：${note.interrupted.x}, ${note.interrupted.y}, ${note.interrupted.z}（${note.interrupted.dimension}）——要不要回去继续，我定`,
      );
    }
    const last = note.sessions.slice(-2).map((item) => `「${item.text}」`).join('');
    if (last) lines.push(`上次玩的：${last}`);
    return lines.join('\n');
  }
}