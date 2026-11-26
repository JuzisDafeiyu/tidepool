// @ts-check
/**
 * 记忆凝练（Reflection，9.9）—— 照旧栈 `src/memory/reflection.ts` 等价搬迁。
 *
 * 问题：全量存 → 半年后检索回来的一堆记忆里可能有互相矛盾的
 * （以前爱甜现在不爱、昨天搜到的错误攻略），她**同时相信** → 前后矛盾。
 *
 * 做法：隔一段时间（默认 7 天）把最近的零碎记忆熬成**一条 opinion**——
 * 「我慢慢想明白了什么」。只新增、不删除、不改写任何旧记忆（9.1 全量保留），
 * 所以「淡化」是认知层的，不是硬盘层的。
 *
 * 三件事必须做对（旧栈注释原话）：
 *   - **原料不够就不熬**（少于 MIN_ITEMS 条直接跳过）：没东西可写时模型只会编；
 *   - **失败静默**：凝练挂了不能影响聊天 / 记忆写入（本身就是后台任务）；
 *   - **成本可控**：一周一次、一次一条、字数上限写死。
 *
 * 宿主依赖（取原料 / 写记忆 / 调模型）全部注入，本文件不碰 Mongo，
 * 这样 `data/tmp/reflection-test.mjs` 能离线验。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { clip } from './digest.js';

const DAY_MS = 86_400_000;

/** 原料少于这么多条就不凝练：没东西可熬，只会编 */
export const MIN_ITEMS = 5;

/** 一条记忆在原料里最多保留多少字 */
const ITEM_CHARS = 160;

/** @type {Record<string,string>} */
const TYPE_LABELS = {
  profile: '身份',
  preference: '偏好',
  fact: '事实',
  plan: '计划',
  event: '事件',
  followup: '待跟进',
  opinion: '看法',
  relation: '关系',
};

/**
 * ISO 周（年 + 周序）：同周重跑覆盖同一条，不会堆出十几条「上周总结」。
 * 跨年那周的归属按 ISO 标准算（周四所在年）。
 * @param {Date} date
 * @returns {{year:number, week:number}}
 */
export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return { year: d.getUTCFullYear(), week };
}

/**
 * 「10月18日」
 * @param {Date} date
 * @returns {string}
 */
export function monthDay(date) {
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/**
 * 这一周的凝练落在哪个 key 上（`reflection:2026-W45`）
 * @param {Date} date
 * @returns {string}
 */
export function reflectionKey(date) {
  const { year, week } = isoWeek(date);
  return `reflection:${year}-W${String(week).padStart(2, '0')}`;
}

/**
 * 这条记忆是不是凝练产物（凝练自己的产物不能当原料，否则越熬越抽象）
 * @param {string} key
 * @returns {boolean}
 */
export function isReflectionKey(key) {
  return String(key ?? '').startsWith('reflection:');
}

/**
 * 原料排版：[类型·月日] 内容
 * @param {Array<{key:string,content:string,type?:string,updatedAt?:number,createdAt?:number}>} items
 * @returns {string}
 */
export function buildMaterial(items) {
  return items
    .filter((item) => String(item.content ?? '').trim().length > 0 && !isReflectionKey(item.key))
    .map((item) => {
      const at = new Date(Number(item.updatedAt ?? item.createdAt ?? 0));
      const when = Number.isFinite(at.getTime()) ? monthDay(at) : '';
      const label = TYPE_LABELS[String(item.type ?? '')] ?? '信息';
      return `[${label}${when ? `·${when}` : ''}] ${clip(String(item.content).trim(), ITEM_CHARS)}`;
    })
    .join('\n');
}

/**
 * 去掉代码块、标题、列表符号、多余空白（旧栈 `clean` 同款）
 * @param {string} raw
 * @param {number} maxChars
 * @returns {string}
 */
export function cleanReflection(raw, maxChars) {
  const text = String(raw ?? '')
    .replace(/```[a-z]*\n?/gi, '')
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').replace(/^#+\s*/, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clip(text, maxChars);
}

/**
 * @typedef {object} ReflectionItem
 * @property {string} key
 * @property {string} content
 * @property {string} [type]
 * @property {number} [updatedAt]
 * @property {number} [createdAt]
 */

/**
 * @typedef {object} ReflectionOptions
 * @property {string} prompt 凝练提示词（prompts/reflection.prompt.md）
 * @property {{enabled:boolean, days:number, maxItems:number, maxChars:number, stateFile:string}} config
 * @property {(limit:number)=>Promise<ReflectionItem[]>} listRecent 最近的记忆（新的在前）
 * @property {(item:{key:string,content:string,type:string,importance:number,tags:string[]})=>Promise<void>} save
 * @property {(messages:Array<{role:string,content:Array<{type:string,text:string}>}>)=>Promise<string>} callModel
 * @property {{info:(m:string)=>void, warn:(m:string)=>void, debug?:(m:string)=>void}} logger
 * @property {()=>Date} [now]
 */

/**
 * 建一个凝练服务（一个插件一份）
 * @param {ReflectionOptions} options
 */
export function createReflection(options) {
  const nowOf = () => (options.now ? options.now() : new Date());
  /** 上次成功运行的时间戳（0 = 没跑过） */
  let lastRunAt = 0;
  let running = false;

  async function readState() {
    try {
      const parsed = /** @type {any} */ (JSON.parse(await readFile(options.config.stateFile, 'utf8')));
      const value = Number(parsed?.lastRunAt ?? 0);
      lastRunAt = Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      // 没有文件 / 解析失败：当作没跑过
      lastRunAt = 0;
    }
  }

  async function writeState() {
    try {
      await mkdir(dirname(options.config.stateFile), { recursive: true });
      const tmp = `${options.config.stateFile}.tmp`;
      await writeFile(tmp, JSON.stringify({ lastRunAt }), 'utf8');
      await rename(tmp, options.config.stateFile);
    } catch (error) {
      options.logger.warn(`记忆凝练状态落盘失败：${String(error)}`);
    }
  }

  const api = {
    /** 读上次运行时间（重启不重跑） */
    init: readState,

    /** 现在是否到了该跑的时间（只读，给自检 / 管理用） */
    due() {
      const interval = Math.max(1, options.config.days) * DAY_MS;
      return nowOf().getTime() - lastRunAt >= interval;
    },

    /** 上次跑的时间（0 = 没跑过） */
    lastRunAt: () => lastRunAt,

    /**
     * 到周期了才跑；返回这次是否真的写了一条
     * @returns {Promise<boolean>}
     */
    async maybeRun() {
      if (!options.config.enabled || running) return false;
      const interval = Math.max(1, options.config.days) * DAY_MS;
      if (nowOf().getTime() - lastRunAt < interval) return false;

      running = true;
      try {
        const written = await api.run();
        /*
         * 失败也记时间：不然「模型一直失败」会变成每小时重试、一周烧掉几十次调用。
         * 凝练是锦上添花，晚一周完全没关系。
         */
        lastRunAt = nowOf().getTime();
        await writeState();
        return written > 0;
      } finally {
        running = false;
      }
    },

    /**
     * 跑一次凝练；返回写入的条数（0 = 没写）
     * @returns {Promise<number>}
     */
    async run() {
      const { logger, config } = options;
      try {
        const limit = Math.max(MIN_ITEMS, config.maxItems);
        const items = await options.listRecent(limit);
        const usable = items.filter((item) => String(item.content ?? '').trim().length > 0 && !isReflectionKey(item.key));
        if (usable.length < MIN_ITEMS) {
          logger.info(`记忆凝练跳过：原料只有 ${usable.length} 条（少于 ${MIN_ITEMS}）`);
          return 0;
        }

        const material = buildMaterial(usable);
        const output = await options.callModel([
          {
            role: 'system',
            content: [{ type: 'text', text: `${options.prompt}\n\n这次不超过 ${config.maxChars} 字。` }],
          },
          { role: 'user', content: [{ type: 'text', text: `最近这些事：\n${material}` }] },
        ]);

        const text = cleanReflection(output, config.maxChars);
        if (!text) {
          logger.warn('记忆凝练：模型没给出可用的内容，这次跳过');
          return 0;
        }

        const key = reflectionKey(nowOf());
        await options.save({
          key,
          content: text,
          type: 'opinion',
          // 4 分：比一般事实重要，但不抢关系档案的名额（不满格就不会自动 pinned）
          importance: 4,
          tags: ['reflection'],
        });

        logger.info(`记忆凝练写下一条（${key}）：${text.slice(0, 40)}…`);
        return 1;
      } catch (error) {
        logger.warn(`记忆凝练失败（不影响聊天，下次周任务再试）：${String(error)}`);
        return 0;
      }
    },
  };

  return api;
}