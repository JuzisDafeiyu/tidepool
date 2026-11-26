// @ts-check
/**
 * 我的世界：世界管理（只读）——等价搬自旧栈 `src/minecraft/worlds.ts`
 *
 * 只做「列出有哪些世界」：读服务端目录里的 level.dat，零风险。
 * 故意不做「创建 / 切换 / 重置」的读逻辑——那在 server.js 里，是另一个决定。
 */
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export class WorldManager {
  /** @param {{serverDir:string, logger:any}} options */
  constructor(options) {
    this.options = options;
  }

  async list() {
    const dir = resolve(this.options.serverDir);
    /** @type {import('node:fs').Dirent[]} */
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    /** @type {{name:string, modifiedAt:number}[]} */
    const worlds = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const name = entry.name;
      if (name.endsWith('_nether') || name.endsWith('_the_end')) continue;
      try {
        const info = await stat(join(dir, name, 'level.dat'));
        worlds.push({ name, modifiedAt: info.mtimeMs });
      } catch {
        // 没有 level.dat，不是世界目录
      }
    }

    worlds.sort((a, b) => b.modifiedAt - a.modifiedAt);
    return worlds;
  }

  /** 说成人话：世界名 + 多久没进 @param {{name:string,modifiedAt:number}[]} worlds @param {number} [now] */
  describe(worlds, now = Date.now()) {
    if (worlds.length === 0) return '还没有创建任何世界。';
    return worlds
      .map((world) => {
        const days = Math.floor((now - world.modifiedAt) / 86_400_000);
        const when = days <= 0 ? '今天玩过' : days === 1 ? '昨天玩过' : `${days} 天没进`;
        return `${world.name}（${when}）`;
      })
      .join('。');
  }
}