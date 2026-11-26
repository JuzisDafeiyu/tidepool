// @ts-check
/**
 * 手机操作的运行时信箱（照旧栈 `src/phone/runtime.ts` 等价搬迁）。
 *
 * 玩手机那一轮是「一口气跑很多步」的长任务，中途会有两样东西要插进来：
 *   - 他插的话（纠偏 / 退回去）—— 需要在下一轮模型调用前让它看见；
 *   - 上一步做了什么 —— 回退要按动作类型做反向动作，不能瞎点。
 *
 * 旧栈在 `wrapModelCall` 里读这份信箱；新栈用 `tools/post-execute` 把同样的内容
 * 贴到手机工具结果后面（见 index.js 的 `phoneRuntimeNote`）。
 */
import { join } from 'node:path';
import { readJsonFile, writeJsonAtomic } from './util.js';

const MAX_STEPS = 30;
const MAX_HINTS = 5;
const MAX_NOTES = 3;
const MAX_NOTE_CHARS = 1_200;

/** 前台应用包名 → 人话活动 */
const APP_ACTIVITY = {
  'tv.danmaku.bili': '在 B 站刷视频',
  'com.max.xiaoheihe': '在小黑盒逛帖子',
  'com.tencent.mobileqq': '在 QQ 聊天',
  'com.tencent.mm': '在微信聊天',
  'com.taobao.taobao': '在淘宝逛',
  'com.jingdong.app.mall': '在京东逛',
  'com.android.browser': '在浏览器上看东西',
};

/**
 * @param {string} dataRoot
 */
export function createRuntime(dataRoot) {
  /** @type {Map<string, Array<any>>} */
  const steps = new Map();
  /** @type {Map<string, string[]>} */
  const hints = new Map();
  /** @type {Map<string, string[]>} */
  const notes = new Map();
  /** @type {Map<string, number>} */
  const backs = new Map();
  /** @type {Map<string, string[]>} */
  const teachingNotes = new Map();

  const activityFile = join(dataRoot, 'activity', 'last-activity.json');

  return {
    /**
     * 记一步动作
     * @param {string} sessionId
     * @param {any} record
     */
    recordStep(sessionId, record) {
      const list = steps.get(sessionId) ?? [];
      list.push(record);
      if (list.length > MAX_STEPS) list.splice(0, list.length - MAX_STEPS);
      steps.set(sessionId, list);
    },

    /**
     * 最近一步做了什么（注入上下文用）
     * @param {string} sessionId
     * @returns {string}
     */
    describeLastStep(sessionId) {
      const list = steps.get(sessionId);
      const last = list?.at(-1);
      if (!last) return '';
      return `${last.app ? `前台 ${last.app}，` : ''}最近一步是${last.label}`;
    },

    /**
     * 这一轮做过的全部动作（副本）
     * @param {string} sessionId
     * @returns {Array<any>}
     */
    listSteps(sessionId) {
      return [...(steps.get(sessionId) ?? [])];
    },

    /**
     * 取一步可回退的动作：只看栈顶
     * @param {string} sessionId
     * @returns {{ok:true, undo:any, record:any} | {ok:false, reason:string}}
     */
    takeUndo(sessionId) {
      const list = steps.get(sessionId);

      if (!list || list.length === 0) {
        return { ok: false, reason: '现在没有可以退回的步骤（这一轮还没动过手）。' };
      }

      const last = list.at(-1);
      if (!last.reversible || !last.undo) {
        return {
          ok: false,
          reason: `这一步是「${last.label}」，已经发生的事撤不回来（发送 / 发布 / 删除这类不可逆）。我只能停在这儿，不会再重复一次。`,
        };
      }

      list.pop();
      return { ok: true, undo: last.undo, record: last };
    },

    /**
     * 他插了一句话，下一轮模型调用要看见
     * @param {string} sessionId
     * @param {string} text
     */
    pushHint(sessionId, text) {
      const list = hints.get(sessionId) ?? [];
      const value = text.trim();
      if (!value) return;
      list.push(value.slice(0, 200));
      if (list.length > MAX_HINTS) list.splice(0, list.length - MAX_HINTS);
      hints.set(sessionId, list);
    },

    /**
     * 取走全部插话
     * @param {string} sessionId
     * @returns {string[]}
     */
    drainHints(sessionId) {
      const list = hints.get(sessionId) ?? [];
      hints.delete(sessionId);
      return list;
    },

    /**
     * 程序塞进手机那一轮的材料（视频摘要 / 这类后台结果）
     * @param {string} sessionId
     * @param {string} text
     */
    pushNote(sessionId, text) {
      const list = notes.get(sessionId) ?? [];
      const value = text.trim();
      if (!value) return;
      list.push(value.slice(0, MAX_NOTE_CHARS));
      if (list.length > MAX_NOTES) list.splice(0, list.length - MAX_NOTES);
      notes.set(sessionId, list);
    },

    /**
     * @param {string} sessionId
     * @returns {string[]}
     */
    drainNotes(sessionId) {
      const list = notes.get(sessionId) ?? [];
      notes.delete(sessionId);
      return list;
    },

    /**
     * @param {string} sessionId
     * @returns {boolean}
     */
    hasNotes(sessionId) {
      return (notes.get(sessionId) ?? []).length > 0;
    },

    /**
     * @param {string} sessionId
     */
    clearNotes(sessionId) {
      notes.delete(sessionId);
    },

    /**
     * 他要退几步（累计）
     * @param {string} sessionId
     * @param {number} [count]
     * @returns {number}
     */
    requestBack(sessionId, count = 1) {
      const next = (backs.get(sessionId) ?? 0) + Math.max(1, count);
      backs.set(sessionId, next);
      return next;
    },

    /**
     * @param {string} sessionId
     * @returns {number}
     */
    takeBackRequest(sessionId) {
      const value = backs.get(sessionId) ?? 0;
      backs.delete(sessionId);
      return value;
    },

    /**
     * @param {string} sessionId
     * @returns {boolean}
     */
    hasBackRequest(sessionId) {
      return (backs.get(sessionId) ?? 0) > 0;
    },

    /**
     * @param {string} sessionId
     * @param {string} text
     */
    noteTeaching(sessionId, text) {
      const list = teachingNotes.get(sessionId) ?? [];
      const value = text.trim();
      if (!value) return;
      list.push(value.slice(0, 200));
      if (list.length > 20) list.splice(0, list.length - 20);
      teachingNotes.set(sessionId, list);
    },

    /**
     * @param {string} sessionId
     * @returns {string[]}
     */
    listTeachingNotes(sessionId) {
      return [...(teachingNotes.get(sessionId) ?? [])];
    },

    /**
     * 一轮手机操作结束时清掉动作栈
     * @param {string} sessionId
     */
    clearSteps(sessionId) {
      steps.delete(sessionId);
      backs.delete(sessionId);
    },

    /**
     * 会话彻底收工时清空全部运行时状态
     * @param {string} sessionId
     */
    clearRuntime(sessionId) {
      steps.delete(sessionId);
      hints.delete(sessionId);
      notes.delete(sessionId);
      backs.delete(sessionId);
      teachingNotes.delete(sessionId);
    },

    /**
     * 从「前台 App」拼一句「刚刚在干嘛」
     * @param {string} sessionId
     * @returns {string}
     */
    describeCurrentActivity(sessionId) {
      const list = steps.get(sessionId);
      const last = list?.at(-1);
      if (!last?.app) return '';
      const known = APP_ACTIVITY[last.app.trim().toLowerCase()];
      return known ?? `在用 ${last.app}`;
    },

    /**
     * 打断 / 收工时固化「刚刚在干嘛」，落盘
     * @param {string} sessionId
     * @param {string} label
     */
    async noteActivity(sessionId, label) {
      void sessionId;
      try {
        await writeJsonAtomic(activityFile, { at: Date.now(), label }, 0);
      } catch {
        /* 固化失败不影响打断本身 */
      }
    },

    /**
     * 读「上次打断时在干嘛」；没有就返回 null
     * @returns {Promise<string | null>}
     */
    async loadActivity() {
      try {
        const parsed = /** @type {any} */ (await readJsonFile(activityFile));
        return typeof parsed?.label === 'string' && parsed.label ? parsed.label : null;
      } catch {
        return null;
      }
    },
  };
}