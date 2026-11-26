// @ts-check
/**
 * 能力时间线（照旧栈 src/capabilities/store.ts）
 *
 * 一个只追加的 jsonl：一行一个事件，双击能读、grep 就能搜。
 * **派生状态一律「读时算」，不落派生字段**——上一行永远不改。
 *
 * 事件：
 *   enabled  能力上线（首次 / 重新上线）
 *   used     她第一次真的伸手用了这类能力（这一版暂不接，等工具调用事件）
 *   disabled 能力下线
 *
 * 刻意不提供任何定时 / 配额接口：**能力可以加，任务不能加**。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export class CapabilityStore {
  constructor(options) {
    this.file = options.file;
    this.logger = options.logger;
  }

  /** 读时间线（坏行跳过） */
  async readEvents() {
    let raw = '';
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch {
      return [];
    }
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((e) => e && typeof e.ability === 'string' && typeof e.kind === 'string');
  }

  /** 当前能力（读时算：enabled 加、disabled 删） */
  async currentAbilities() {
    const events = await this.readEvents();
    const map = new Map();
    for (const event of events) {
      if (event.kind === 'enabled') {
        map.set(event.ability, { ability: event.ability, module: event.module ?? '其他', at: event.at });
      } else if (event.kind === 'disabled') {
        map.delete(event.ability);
      }
    }
    return [...map.values()].sort((a, b) => String(a.module).localeCompare(String(b.module)));
  }

  /**
   * 同步当前能力集合：只记**新增 / 下线**，已有能力不动（不刷时间线）。
   * @param {Array<{ability: string, module?: string}>} abilities
   * @returns {Promise<{added: string[], removed: string[]}>}
   */
  async sync(abilities) {
    const before = await this.currentAbilities();
    const beforeSet = new Set(before.map((a) => a.ability));
    const nowSet = new Set(abilities.map((a) => a.ability));

    const added = abilities.filter((a) => !beforeSet.has(a.ability));
    const removed = before.filter((a) => !nowSet.has(a.ability));

    const lines = [
      ...added.map((a) => ({ at: new Date().toISOString(), kind: 'enabled', ability: a.ability, module: a.module })),
      ...removed.map((a) => ({ at: new Date().toISOString(), kind: 'disabled', ability: a.ability, module: a.module })),
    ];
    if (lines.length > 0) await this.appendMany(lines);

    return {
      added: added.map((a) => a.ability),
      removed: removed.map((a) => a.ability),
    };
  }

  /** 追加上线事件（工具首次使用后记一笔，留给以后接「used」用） */
  async markUsed(ability) {
    await this.appendMany([
      { at: new Date().toISOString(), kind: 'used', ability, module: '' },
    ]);
  }

  async appendMany(lines) {
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      // 串行化，保证时间线顺序（appendFile 并发不保证顺序，见 xi-observe 的坑）
      for (const line of lines) {
        await fs.appendFile(this.file, `${JSON.stringify(line)}\n`, 'utf8');
      }
    } catch (error) {
      this.logger?.warn?.(`能力时间线写入失败：${String(error)}`);
    }
  }
}
