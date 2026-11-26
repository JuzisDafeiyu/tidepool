// @ts-check
/**
 * mc_do —— 一次调用连着做完一串动作。
 *
 * 抄自 github.com/Dwinovo/minecraft-numen（言出法随）最值钱的那条思路：
 * 它不让模型走一步问一句，而是让模型写一段 Lua 程序丢进沙箱，一次调用连着跑几十步。
 *
 * 我们这边没有 Lua 沙箱，等价物就是这一串步骤：一次提交，服务端按顺序跑，只在最后回一次话。
 * 抄不动的也记在这：它能在脚本里读结果、分支、循环判断；这里只支持「按顺序 + 一步可重复 times」，
 * 判断还得靠她自己看一眼再决定。`follow` 和 `stop` 不进批量（一个会一直挂着不走，一个是急停）。
 */

const number = (/** @type {any} */ value, /** @type {number} */ fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};
const integer = (/** @type {any} */ value, /** @type {number} */ fallback) => Math.round(number(value, fallback));
const text = (/** @type {any} */ value) => String(value ?? '').trim();
const hasXYZ = (/** @type {any} */ step) =>
  step?.x !== undefined && step?.y !== undefined && step?.z !== undefined;

/**
 * 每一步长什么样：`args` 把步骤字段翻成 actions 方法的参数，顺序跟 `lib/actions.js` 里一致。
 * `method` 只在方法名和动作名对不上时写（place 有两种放法）。
 */
export const STEP_SPEC = {
  goto: {
    need: ['x', 'y', 'z'],
    args: (/** @type {any} */ s) => [
      integer(s.x, 0),
      integer(s.y, 0),
      integer(s.z, 0),
      number(s.range, 1),
      s.dig === true,
    ],
  },
  mine: { need: ['block'], args: (/** @type {any} */ s) => [text(s.block), integer(s.count, 1)] },
  branch_mine: { args: (/** @type {any} */ s) => [integer(s.length, 12), s.direction ? text(s.direction) : undefined] },
  collect: { args: (/** @type {any} */ s) => [integer(s.limit, 4)] },
  eat: { args: () => [] },
  equip: { need: ['item'], args: (/** @type {any} */ s) => [text(s.item)] },
  drop: { need: ['item'], args: (/** @type {any} */ s) => [text(s.item), integer(s.count, 1)] },
  use: {
    need: ['x', 'y', 'z'],
    args: (/** @type {any} */ s) => [integer(s.x, 0), integer(s.y, 0), integer(s.z, 0)],
  },
  place: {
    need: ['block'],
    method: (/** @type {any} */ s) => (hasXYZ(s) ? 'place' : 'placeNear'),
    args: (/** @type {any} */ s) =>
      hasXYZ(s)
        ? [text(s.block), integer(s.x, 0), integer(s.y, 0), integer(s.z, 0), s.force === true]
        : [text(s.block), s.force === true],
  },
  craft: { need: ['item'], args: (/** @type {any} */ s) => [text(s.item), integer(s.count, 1)] },
  smelt: { need: ['item'], args: (/** @type {any} */ s) => [text(s.item), integer(s.count, 1)] },
  build: {
    need: ['block', 'from', 'to'],
    args: (/** @type {any} */ s) => [text(s.block), s.from, s.to],
  },
  farm: { need: ['kind'], args: (/** @type {any} */ s) => [text(s.kind)] },
  feed: { args: (/** @type {any} */ s) => [s.animal ? text(s.animal) : undefined] },
  attack: { args: (/** @type {any} */ s) => [s.target ? text(s.target) : undefined] },
  sleep: { args: () => [] },
};

export const STEP_ACTIONS = Object.keys(STEP_SPEC);

const MAX_STEPS = 24;
const MAX_TIMES = 16;

/** 走一步路能走几十秒，光在步与步之间查喊停的话，他喊完还得等这一步走完。 */
const STOP_CHECK_MS = 250;
class StopRequested extends Error {}

/** 把一步的结果压成一行（结果本来可能好几行，批量里只留最要紧的那句） */
function oneLine(/** @type {any} */ value) {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '（没说什么）';
  return raw.length > 170 ? `${raw.slice(0, 170)}…` : raw;
}

/**
 * 跑一个动作，但喊停时不陪它等：每 250 毫秒查一次，命中就让它自己收手。
 * 这一条是补的——不然 `goto` 正在走的时候喊停，要等它走完才算数。
 */
async function runWithStop(
  /** @type {any} */ actions,
  /** @type {string} */ method,
  /** @type {any[]} */ args,
  /** @type {() => boolean} */ checkStop,
  /** @type {any} */ logger,
) {
  const promise = Promise.resolve().then(() => actions[method](...args));
  promise.catch(() => {}); // race 输掉的那一边别冒泡成 unhandled rejection

  /** @type {any} */
  let timer = null;
  const watcher = new Promise((_, reject) => {
    timer = setInterval(() => {
      let stop = false;
      try {
        stop = checkStop() === true;
      } catch {
        stop = false;
      }
      if (!stop) return;
      clearInterval(timer);
      timer = null;
      reject(new StopRequested('stop'));
    }, STOP_CHECK_MS);
  });

  try {
    return await Promise.race([promise, watcher]);
  } catch (error) {
    if (error instanceof StopRequested) {
      try {
        await actions.stop();
      } catch (inner) {
        logger?.debug?.(`[MC] 喊停后 stop() 没成：${inner instanceof Error ? inner.message : String(inner)}`);
      }
    }
    throw error;
  } finally {
    if (timer) clearInterval(timer);
  }
}

/**
 * 顺序跑一串步骤。
 * @param {{
 *   steps:any[],
 *   actions:any,
 *   session?:any,
 *   onError?:'stop'|'continue',
 *   budgetMs?:number,
 *   checkStop?:() => boolean,
 *   logger?:any,
 * }} options
 * @returns {Promise<string>}
 */
export async function runSteps(options) {
  const { steps, actions, session, logger } = options;
  const onError = options.onError === 'continue' ? 'continue' : 'stop';
  const budgetMs = Math.max(5_000, Math.min(number(options.budgetMs, 240_000), 600_000));
  const checkStop = typeof options.checkStop === 'function' ? options.checkStop : () => false;

  const list = Array.isArray(steps) ? steps : [];
  if (!list.length) return '要我做什么？steps 里一步都没有。';
  if (list.length > MAX_STEPS) return `一次最多 ${MAX_STEPS} 步，拆成两次说。`;

  const deadline = Date.now() + budgetMs;
  /** @type {string[]} */
  const lines = [];
  let done = 0;
  let failed = 0;
  let halted = '';

  for (let i = 0; i < list.length; i += 1) {
    const step = list[i] ?? {};
    const action = text(step.action);
    const label = `${i + 1}. ${action || '（没说做什么）'}`;
    /** @type {any} */
    const spec = STEP_SPEC[action];

    if (!spec) {
      halted = `第 ${i + 1} 步的动作名「${action}」我不认识`;
      break;
    }
    const missing = (spec.need ?? []).filter((/** @type {string} */ key) => step[key] === undefined || step[key] === '');
    if (missing.length) {
      halted = `第 ${i + 1} 步 ${action} 缺 ${missing.join(' / ')}`;
      break;
    }

    const times = Math.max(1, Math.min(integer(step.times, 1), MAX_TIMES));
    const method = spec.method ? spec.method(step) : action;
    const args = spec.args(step) ?? [];

    for (let n = 0; n < times; n += 1) {
      const tag = `${label}${times > 1 ? ` ${n + 1}/${times}` : ''}`;
      if (checkStop()) {
        halted = '他说别玩了，这就停';
        break;
      }
      if (session && session.connected === false) {
        halted = '掉线了（不在游戏里）';
        break;
      }
      if (Date.now() > deadline) {
        halted = `时间用完了（${Math.round(budgetMs / 1000)} 秒），后面的没做`;
        break;
      }
      try {
        const result = await runWithStop(actions, method, args, checkStop, logger);
        done += 1;
        lines.push(`${tag} ✓ ${oneLine(result)}`);
      } catch (error) {
        if (error instanceof StopRequested) {
          halted = '他说别玩了，这就停';
          break;
        }
        failed += 1;
        const why = error instanceof Error ? error.message : String(error);
        logger?.debug?.(`[MC] mc_do 第 ${i + 1} 步 ${action} 失败：${why}`);
        lines.push(`${tag} ✗ ${oneLine(why)}`);
        if (onError !== 'continue') {
          halted = `第 ${i + 1} 步 ${action} 没做成：${oneLine(why)}`;
          break;
        }
      }
    }
    if (halted) break;
  }

  const attempts = done + failed;
  const head = halted
    ? `一条串下来做了 ${attempts} 次${failed ? `（${failed} 次没成）` : ''}，然后停了`
    : `一条串下来 ${attempts} 次全做完${failed ? `，其中 ${failed} 次没成` : ''}`;

  let now = '';
  try {
    const brief = session?.brief?.();
    if (typeof brief === 'string' && brief.trim()) now = `现在：${oneLine(brief)}`;
  } catch {
    /* brief 只是锦上添花，读不出来就算了 */
  }

  return [head, ...lines, halted ? `停在这：${halted}` : '', now].filter(Boolean).join('\n');
}