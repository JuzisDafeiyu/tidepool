// @ts-check
/**
 * 教学模式（照旧栈 `src/phone/teach.ts` 等价搬迁）。
 *
 * 橘子一步步教它做一件事时，它不能自己连着点：
 * 每动一步之前先问橘子「下一步干嘛」，问过才允许做一个动作，做完又回到「先问」。
 *
 * 为什么要做成机制而不是写提示词：模型被要求「一步步问」时，
 * 问过第一次就会觉得懂了，接着自己连点十几下——光靠提示词拦不住。
 */

const DEFAULT_TEACHING_TTL_MS = 30 * 60 * 1000;

/** 橘子开始教它做事：接下来一步一询问 */
const TEACH_START_PATTERN =
  /(?:我|俺|要|想|来|先|再|然后|今天|现在)\s*(?:一步步|先|再|来)?\s*教(?:教)?你|跟着我(?:点|做|操作|走)|一步一步(?:教|来|做|走)|看着我(?:点|做|操作)|学着点/;

/** 橘子说不用教了：退出教学模式 */
const TEACH_STOP_PATTERN =
  /不用教了|别教了|别教我了|不用问了|不用问我|别再问|学会了|学会啦|我自己来|不用一步步|直接做就行|这回不用问|(?:退出|关掉|关闭|结束|停掉|取消|不用|无需)[^，。,.!?！？\n]{0,2}教学/;

/** 他说的是「别退出 / 不要退出教学」：维持现状 */
const TEACH_KEEP_PATTERN =
  /(?:别|不要|不准|先别)[^，。,.!?！？\n]{0,2}(?:退出|关掉|关闭|结束|停掉|取消)[^，。,.!?！？\n]{0,2}教学/;

/**
 * 只看文本，判断他说的是不是教学模式开关（退出优先）
 * @param {string} text
 * @returns {'start'|'stop'|'none'}
 */
export function scanTeachingText(text) {
  const value = (text ?? '').trim();
  if (!value) return 'none';
  if (TEACH_KEEP_PATTERN.test(value)) return 'none';
  if (TEACH_STOP_PATTERN.test(value)) return 'stop';
  if (TEACH_START_PATTERN.test(value)) return 'start';
  return 'none';
}

/**
 * @param {{ttlMs?:number}} [options]
 */
export function createTeaching(options = {}) {
  const ttlMs = options.ttlMs ?? DEFAULT_TEACHING_TTL_MS;
  /** @type {Map<string, {needAsk:boolean, at:number}>} */
  const sessions = new Map();

  function alive(sessionId) {
    const state = sessions.get(sessionId);
    if (!state) return undefined;
    if (Date.now() - state.at > ttlMs) {
      sessions.delete(sessionId);
      return undefined;
    }
    state.at = Date.now();
    return state;
  }

  return {
    scan: scanTeachingText,

    /**
     * 按橘子这句话切换教学模式
     * @param {string} sessionId
     * @param {string} text
     * @returns {'start'|'stop'|'none'}
     */
    apply(sessionId, text) {
      const signal = scanTeachingText(text);
      if (signal === 'start') sessions.set(sessionId, { needAsk: true, at: Date.now() });
      else if (signal === 'stop') sessions.delete(sessionId);
      return signal;
    },

    start(sessionId) {
      sessions.set(sessionId, { needAsk: true, at: Date.now() });
    },

    stop(sessionId) {
      sessions.delete(sessionId);
    },

    isTeaching(sessionId) {
      return sessionId ? Boolean(alive(sessionId)) : false;
    },

    /** 它刚问过橘子并拿到回答：允许做下一步 */
    allowNextStep(sessionId) {
      const state = alive(sessionId);
      if (state) state.needAsk = false;
    },

    /**
     * 申请一次动手机会
     * @param {string} sessionId
     * @returns {boolean}
     */
    takeStepPermission(sessionId) {
      const state = alive(sessionId);
      if (!state) return true;
      if (state.needAsk) return false;
      state.needAsk = true;
      return true;
    },
  };
}