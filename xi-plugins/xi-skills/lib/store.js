// @ts-check
/**
 * 过程技能存储（等价搬自旧栈 `src/skills/procedure-store.ts`）
 *
 * 存的是「怎么做事」：目标 + 步骤（自然语言）+ 成功判据。旧 UI 脚本那套（坐标 / resourceId）不搬。
 *
 * 免疫系统（旧栈 20261031 补的那几条，原样保留）：
 *   - 草稿连续失败 3 次就不再进注入清单（但 `skill_list` 还查得到）；
 *   - 90 天没用 → 休眠；再用一次就唤醒；
 *   - 草稿只有**真跑通一次**才转正。
 * 老数据兼容：文件不存在 / 不是数组 / 单条缺字段 → 跳过那一条，绝不让读旧格式把启动搞崩。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 多久没用就标休眠 */
const DORMANT_DAYS = 90;
/** 草稿连续失败到这个次数就不再进注入清单 */
const DRAFT_FAIL_LIMIT = 3;
/** 注入清单最多列几条 */
const ROSTER_MAX = 10;

/**
 * @param {{ file:string, logger?:any, now?: () => number }} options
 */
export function createProcedureStore(options) {
  const log = options.logger ?? { info: () => {}, warn: () => {} };
  const now = options.now ?? Date.now;
  /** @type {any[]} */
  let items = [];

  async function persist() {
    try {
      await mkdir(dirname(options.file), { recursive: true });
      await writeFile(options.file, JSON.stringify(items, null, 2), 'utf8');
    } catch (error) {
      log.warn?.(`技能落盘失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    async init() {
      try {
        const raw = await readFile(options.file, 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          items = parsed.map(toProcedure).filter(Boolean);
        }
      } catch {
        // 没有文件 / 解析失败 / 旧格式：当作空库（不崩）
      }
      this.refreshDormant();
    },

    /** 全部（默认按 updatedAt 倒序）；传 status 就过滤 */
    list(status) {
      this.refreshDormant();
      const all = [...items].sort((a, b) => b.updatedAt - a.updatedAt);
      return status ? all.filter((item) => item.status === status) : all;
    },

    /** 按 id / id 前缀 / 名字 / 别名（精确 → 模糊）找 */
    find(idOrName, ownerId) {
      const key = String(idOrName ?? '').trim();
      if (!key) return null;
      const lower = key.toLowerCase();
      const mine = items.filter((item) => item.ownerId === ownerId);
      return (
        mine.find((item) => item.skillId === key) ??
        mine.find((item) => item.skillId.startsWith(key)) ??
        mine.find((item) => item.name.toLowerCase() === lower || item.aliases.some((a) => a.toLowerCase() === lower)) ??
        mine.find((item) => item.name.includes(key) || item.aliases.some((a) => a.includes(key))) ??
        null
      );
    },

    /** 按名 / 别名 / 目标模糊找（skill_recall） */
    search(query, ownerId) {
      const key = String(query ?? '').trim().toLowerCase();
      if (!key) return [];
      return items
        .filter((item) => item.ownerId === ownerId)
        .filter(
          (item) =>
            item.name.toLowerCase().includes(key) ||
            item.aliases.some((alias) => alias.toLowerCase().includes(key)) ||
            item.goal.toLowerCase().includes(key),
        )
        .sort((a, b) => b.successCount - a.successCount || b.updatedAt - a.updatedAt);
    },

    /** 新建（默认草稿：没真跑通不算「会」） */
    save(input, ownerId) {
      const at = now();
      const item = {
        skillId: randomUUID(),
        ownerId,
        name: String(input.name).trim(),
        aliases: (input.aliases ?? []).map((alias) => String(alias).trim()).filter(Boolean),
        goal: String(input.goal).trim(),
        steps: input.steps.map((step) => String(step).trim()).filter(Boolean),
        successCriteria: String(input.successCriteria).trim(),
        status: input.status ?? 'draft',
        source: input.source ?? 'self',
        ...(input.verify ? { verify: normalizeVerify(input.verify) } : {}),
        successCount: 0,
        failCount: 0,
        createdAt: at,
        updatedAt: at,
      };
      items.push(item);
      void persist();
      log.info?.(`技能+：${item.name}（${item.status}）`);
      return item;
    },

    /** 改（只改传了的字段） */
    update(id, patch, ownerId) {
      const item = this.find(id, ownerId);
      if (!item) return null;
      if (patch.name !== undefined) item.name = String(patch.name).trim();
      if (patch.aliases !== undefined) item.aliases = patch.aliases.map((a) => String(a).trim()).filter(Boolean);
      if (patch.goal !== undefined) item.goal = String(patch.goal).trim();
      if (patch.steps !== undefined) item.steps = patch.steps.map((s) => String(s).trim()).filter(Boolean);
      if (patch.successCriteria !== undefined) item.successCriteria = String(patch.successCriteria).trim();
      if (patch.verify !== undefined) {
        const verify = normalizeVerify(patch.verify);
        if (verify) item.verify = verify;
        else delete item.verify;
      }
      if (patch.source === 'taught' || patch.source === 'self') item.source = patch.source;
      if (patch.status !== undefined) {
        item.status = patch.status;
        if (patch.status === 'active' && !item.promotedAt) item.promotedAt = now();
      }
      item.updatedAt = now();
      void persist();
      return item;
    },

    /** 删（她自己的选择权） */
    remove(id, ownerId) {
      const item = this.find(id, ownerId);
      if (!item) return null;
      items = items.filter((entry) => entry.skillId !== item.skillId);
      void persist();
      log.info?.(`技能-：${item.name}`);
      return item;
    },

    /**
     * 跑通一次：草稿转正 + 计数 + 记使用时间；休眠的也一并唤醒
     * @param {string} id
     * @param {string} ownerId
     * @param {string} [note] 这次怎么做的 / 有什么不一样（一句人话，≤200 字）
     */
    markSuccess(id, ownerId, note) {
      const item = this.find(id, ownerId);
      if (!item) return null;
      item.successCount += 1;
      item.lastUsedAt = now();
      item.updatedAt = now();
      setNote(item, note);
      if (item.status === 'draft' || item.status === 'dormant') {
        item.status = 'active';
        if (!item.promotedAt) item.promotedAt = now();
      }
      void persist();
      return item;
    },

    /**
     * 用了一次（没跑通）：记失败 + 使用时间；休眠的重新上场
     * @param {string} id
     * @param {string} ownerId
     * @param {string} [note] 卡在哪一步 / 为什么没成（一句人话，≤200 字）
     */
    markUsed(id, ownerId, note) {
      const item = this.find(id, ownerId);
      if (!item) return null;
      item.failCount += 1;
      item.lastUsedAt = now();
      item.updatedAt = now();
      setNote(item, note);
      if (item.status === 'dormant') item.status = 'active';
      void persist();
      return item;
    },

    /** 长期没用 → 休眠（惰性刷新：读之前先跑一遍） */
    refreshDormant() {
      const at = now();
      const cutoff = DORMANT_DAYS * 24 * 60 * 60 * 1000;
      let changed = false;

      for (const item of items) {
        const last = item.lastUsedAt ?? item.promotedAt ?? item.updatedAt;
        if (item.status === 'active' && at - last > cutoff) {
          item.status = 'dormant';
          changed = true;
          continue;
        }
        if (item.status === 'dormant' && at - last <= cutoff) {
          item.status = 'active';
          changed = true;
        }
      }

      if (changed) void persist();
    },

    /** 注入用：她会什么（清单，不展开步骤） */
    renderRoster(ownerId) {
      this.refreshDormant();
      const usable = items
        .filter((item) => item.ownerId === ownerId && item.status !== 'dormant')
        .filter((item) => !(item.status === 'draft' && item.failCount >= DRAFT_FAIL_LIMIT));

      // 熟手按「教过的优先 + 跑通次数」排；再留一个位给最近新学的草稿——
      // 只按成功次数排的话，新东西永远上不了一次台。
      const known = usable
        .filter((item) => item.status === 'active')
        .sort((a, b) => rank(b) - rank(a))
        .slice(0, ROSTER_MAX);
      const fresh = usable
        .filter((item) => item.status === 'draft')
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];

      // 有新的就把最后一个位让给它，没有就按熟手排满
      const picked = fresh ? [...known.slice(0, ROSTER_MAX - 1), fresh] : known;
      if (picked.length === 0) return '';

      const lines = picked.map((item) => {
        const badges = [
          item.source === 'taught' ? '你教的' : '',
          `会用 ${item.successCount} 次`,
          item.status === 'draft' ? '还没真跑通' : '',
        ].filter(Boolean);
        return `- ${item.name}（${badges.join('，')}）`;
      });

      return [
        '【你会做的事（用不用随你）】',
        ...lines,
        '（照做之后：成了用 skill_done 记一笔，没成用 skill_fail 记一笔——失败多了会被降下去，不会一直占着这里。）',
      ].join('\n');
    },
  };
}

/** 宽松地读一条：缺关键字段就返回 null（跳过这条，不崩） */
function toProcedure(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const item = /** @type {any} */ (raw);
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  if (!name) return null;
  const status = item.status;
  return {
    skillId: typeof item.skillId === 'string' ? item.skillId : randomUUID(),
    ownerId: typeof item.ownerId === 'string' ? item.ownerId : '',
    name,
    aliases: Array.isArray(item.aliases) ? item.aliases.filter((alias) => typeof alias === 'string') : [],
    goal: typeof item.goal === 'string' ? item.goal : '',
    steps: Array.isArray(item.steps) ? item.steps.filter((step) => typeof step === 'string') : [],
    successCriteria: typeof item.successCriteria === 'string' ? item.successCriteria : '',
    status: status === 'draft' || status === 'active' || status === 'dormant' ? status : 'draft',
    source: item.source === 'taught' ? 'taught' : 'self',
    ...(normalizeVerify(item.verify)
      ? { verify: normalizeVerify(item.verify) }
      : {}),
    ...(typeof item.lastNote === 'string' && item.lastNote.trim() ? { lastNote: item.lastNote.slice(0, 200) } : {}),
    successCount: Number(item.successCount ?? 0),
    failCount: Number(item.failCount ?? 0),
    promotedAt: typeof item.promotedAt === 'number' ? item.promotedAt : undefined,
    lastUsedAt: typeof item.lastUsedAt === 'number' ? item.lastUsedAt : undefined,
    createdAt: Number(item.createdAt ?? Date.now()),
    updatedAt: Number(item.updatedAt ?? Date.now()),
  };
}

/** 记一句「这次做得怎么样」：只有真给了内容才覆盖，空着不冲掉上一次 */
function setNote(item, note) {
  const text = String(note ?? '').trim();
  if (!text) return;
  item.lastNote = text.slice(0, 200);
}

/** 判据里能机器验的那部分：只留非空字符串字段 */
function normalizeVerify(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const verify = /** @type {any} */ (raw);
  /** @type {{text?:string, absent?:string, package?:string}} */
  const out = {};
  for (const key of ['text', 'absent', 'package']) {
    const value = typeof verify[key] === 'string' ? verify[key].trim() : '';
    if (value) out[key] = value.slice(0, 120);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** 注入清单的排序：他教过的先露脸，然后按跑通次数 */
function rank(item) {
  return (item.source === 'taught' ? 1 : 0) * 1_000_000 + item.successCount * 1_000 + item.updatedAt / 1e9;
}

export { DORMANT_DAYS, DRAFT_FAIL_LIMIT, normalizeVerify, ROSTER_MAX, setNote };