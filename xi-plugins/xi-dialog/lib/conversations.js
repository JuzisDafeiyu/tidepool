// @ts-check
/**
 * 会话池：同一段对话复用同一个 agent。
 *
 * 为什么必须做：之前每条消息都新建 agent（`private:<qq>:<时间戳>`），
 * 三分钟前说的话、她刚回的那句，下一轮 agent 本身根本不记得——
 * 只能靠记忆注入和数据库原话兜，接话就容易「重新认识你」。
 *
 * 口径（照旧栈同一会话串行的思路）：
 *   - 私聊一个会话、每个群一个会话，各自一条；
 *   - 闲置 `idleMs`（默认 20 分钟）才释放；有消息就续命；
 *   - 同时最多 `maxSize` 段，超了先放最久没动的；
 *   - agent 出错就当场丢掉，别把坏掉的上下文留给下一句。
 */

/**
 * @param {{
 *   createAgent: (sessionId: string) => Promise<{ handle: any, sid: string }>,
 *   idleMs?: number,
 *   maxSize?: number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (timer: any) => void,
 *   logger?: { info?: (msg: string) => void, warn?: (msg: string) => void, debug?: (msg: string) => void },
 * }} options
 */
export function createConversationPool(options) {
  const idleMs = Math.max(60_000, Number(options.idleMs ?? 12 * 60 * 60_000));
  const maxSize = Math.max(1, Number(options.maxSize ?? 20));
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  const logger = options.logger ?? {};

  /** key -> { handle, sid, lastAt, timer } */
  const entries = new Map();

  const drop = async (key) => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    if (entry.timer) clearTimer(entry.timer);
    try {
      await entry.handle.dispose();
    } catch {
      /* 放不掉也不影响下一段 */
    }
  };

  const evictOldest = async (exceptKey) => {
    if (entries.size <= maxSize) return;
    const oldest = [...entries.entries()]
      .filter(([key, entry]) => key !== exceptKey && entry.busy !== true)
      .sort((a, b) => a[1].lastAt - b[1].lastAt)[0];
    if (!oldest) return;
    logger.debug?.(`会话池满了，放掉最久没动的：${oldest[0]}`);
    await drop(oldest[0]);
  };

  return {
    get size() {
      return entries.size;
    },

    /**
     * 取这段对话的 agent；没有就建一个。
     * @param {string} key 会话键（`private:<qq>` / `group:<gid>`）
     * @param {string} sessionSeed 新建 agent 时的会话 id 种子
     */
    async acquire(key, sessionSeed) {
      let entry = entries.get(key);
      if (entry) {
        entry.lastAt = Date.now();
        entry.busy = true;
        if (entry.timer) {
          clearTimer(entry.timer);
          entry.timer = null;
        }
        return entry;
      }

      const created = await options.createAgent(sessionSeed);
      entry = { handle: created.handle, sid: created.sid, lastAt: Date.now(), timer: null, busy: true };
      entries.set(key, entry);
      await evictOldest(key);
      logger.debug?.(`会话池：新建 ${key}（当前 ${entries.size} 段）`);
      return entry;
    },

    /** 这一轮结束：闲置一段时间再释放（有消息会续命） */
    scheduleIdle(key) {
      const entry = entries.get(key);
      if (!entry) return;
      entry.busy = false;
      if (entry.timer) clearTimer(entry.timer);
      entry.timer = setTimer(() => {
        logger.info?.(`会话池：${key} 闲置 ${Math.round(idleMs / 60_000)} 分钟，放掉`);
        void drop(key);
      }, idleMs);
      entry.timer?.unref?.();
    },

    /** 这段对话的 agent 出问题了：立刻丢，下一句重建 */
    release(key) {
      return drop(key);
    },

    async disposeAll() {
      const keys = [...entries.keys()];
      for (const key of keys) await drop(key);
    },
  };
}

/**
 * 新建 agent 时会话 id 撞上「已存在」——换一个带时间戳的，不要卡死。
 * （dsh 的会话即使 dispose 了，短期内仍可能占着这个 id）
 *
 * @param {(sessionId: string) => Promise<any>} create
 * @param {string} seed
 */
export async function createWithSessionFallback(create, seed) {
  try {
    return await create(seed);
  } catch (error) {
    if (!/already exists/i.test(String(error))) throw error;
    return create(`${seed}:${Date.now()}`);
  }
}

/**
 * 这一轮结束要不要**立刻放掉**写句柄（16514378：QQ 与 dsh 界面共用 `xi-main`）。
 *
 * 宿主的规矩是「同一条会话只有一个写句柄」（`SessionAlreadyOwnedError` → 界面侧
 * 报 `session/writer-held`）。我们常驻 agent 就等于把 `xi-main` 霸占了，他从界面点开
 * 会打不开、打不开就谈不上「同一条」。
 *
 * 所以共用模式下：**私聊主会话每轮说完就放手**，下一句再 `resume` 回来。上下文不会丢
 * ——resume 是从磁盘会话读回历史的；代价只是每句多一次读盘 + 重建 agent。
 *
 * 群里 / 陌生人的会话不受影响（他们和界面无关，留着复用更快）。
 *
 * @param {{share?: boolean, messageType?: string, sender?: number, ownerQq?: number}} input
 */
export function releaseAfterTurn(input) {
  if (input?.share !== true) return false;
  if (input?.messageType !== 'private') return false;
  const owner = Number(input?.ownerQq ?? 0) || 0;
  if (owner <= 0) return false;
  return Number(input?.sender ?? 0) === owner;
}