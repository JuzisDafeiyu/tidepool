// @ts-check
/**
 * agent trace —— 一轮一行，落 `data/logs/agent-trace-YYYY-MM-DD.jsonl`
 *
 * 等价搬自旧栈 `src/agent/trace.ts`（**只搬落盘这一半**）。旧栈是「先写 Mongo `agent_traces`，
 * 连不上库才落本地文件 + 恢复后补导入」；新栈按 20261103 定下的口径反过来：**本地文件是唯一写处**
 * （周视图 `xi-insight` 读它，断库也不丢「她自己起了几轮」这个维度）。
 * 代价：不再有 `agent_traces` 集合可查——旧库里那 686 条历史仍在，周视图会回退去读它。
 *
 * 几条硬规矩（照旧栈）：
 *   - 这是排查用的，**不改变她的行为**：任何异常都吞掉，绝不抛给对话主流程；
 *   - 内容统一脱敏（sk- / Bearer / token= / cookie / URL 参数 / QQ / 手机号），再截断；
 *   - 一轮里可能记多条模型调用（round），按 `turnId + round` 区分；
 *   - 截断口径与旧栈一致：单条正文 8000 字、单个 tool_call 参数 4000 字、单轮最多 100 条消息。
 *
 * 与 `xi-observe` 的分工：那里记「哪里坏了 / 做过的动作」，这里记「一整轮她怎么想的」。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/** 单条消息文本截断长度（旧栈 MAX_CONTENT_CHARS） */
export const MAX_CONTENT_CHARS = 8_000;
/** 单个 tool_call 参数截断长度（旧栈 MAX_ARGS_CHARS） */
export const MAX_ARGS_CHARS = 4_000;
/** 单轮最多记多少条消息（旧栈 MAX_MESSAGES） */
export const MAX_MESSAGES = 100;
/** 思考正文上限（旧栈 DEFAULT_REASONING_MAX_CHARS） */
export const MAX_REASONING_CHARS = 4_000;

/** 她自己的会话前缀：只记这些，UI 会话 / 子代理一律不记 */
const TRACED_PREFIXES = ['xi-main', 'xi-group-', 'private:', 'self:'];

/** 自己起意的标记最多认多久（防「标了但一轮没跑」把很久以后的轮次也算成她自己起的） */
const SELF_FLAG_TTL_MS = 5 * 60_000;

/**
 * 是不是要记的会话。
 * @param {string} sessionId
 */
export function isTracedSession(sessionId) {
  const id = String(sessionId ?? '');
  return TRACED_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/**
 * 本地文件名（按本地日分片，与旧栈同名）。
 * @param {Date} [at]
 */
export function traceFileName(at = new Date()) {
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `agent-trace-${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}.jsonl`;
}

/**
 * 脱敏。
 *
 * 前三条**逐字照旧栈 `src/core/redact.ts`**（sk- / Bearer / password|token|api_key|secret=值）；
 * 最后一条是新栈补的、只遮 cookie 的**值**（遮到 `;` 或换行就停，不吃整行）——
 * 工具返回里常有 `Set-Cookie:`，旧栈在 trace 里没遮过它，这是新栈发现的口子。
 * @param {string} text
 */
export function redact(text) {
  return String(text ?? '')
    .replace(/(sk-[A-Za-z0-9_-]{4})[A-Za-z0-9_-]+/g, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1<redacted>')
    .replace(/((?:password|passwd|pwd|token|api[_-]?key|secret)\s*[=:]\s*)\S+/gi, '$1<redacted>')
    .replace(/((?:cookie|set-cookie)\s*:\s*)[^;\n]+/gi, '$1<redacted>');
}

/**
 * 一段文本 → 脱敏 + 截断。
 * @param {unknown} value
 * @param {number} [max]
 */
export function clampText(value, max = MAX_CONTENT_CHARS) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : safeStringify(value);
  return redact(text).slice(0, Math.max(0, max));
}

/** @param {unknown} value */
function safeStringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return '[无法序列化]';
  }
}

/**
 * 一轮的 key：同一会话的同一 turn。
 * @param {string} sessionId
 * @param {number} turn
 */
function keyOf(sessionId, turn) {
  return `${sessionId}#${turn}`;
}

/** 从 content blocks 里取纯文本 */
function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/**
 * 建一个「一轮一行」的采集器。
 *
 * @param {{
 *   dir: string,
 *   log?: { info?: (text: string) => void, warn?: (text: string) => void, debug?: (text: string) => void },
 *   now?: () => number,
 * }} options
 */
export function createDialogTrace(options) {
  const dir = String(options.dir);
  const log = options.log ?? {};
  const now = options.now ?? Date.now;

  /** @type {Map<string, any>} */
  const turns = new Map();
  /** @type {Map<string, number>} sessionId → 标记时间 */
  const pendingSelf = new Map();
  /** 写盘串行队列：appendFile 并发不保证顺序，trace 的价值就在「按时间看」 */
  let chain = Promise.resolve();
  let written = 0;
  let failures = 0;

  /** @type {Map<string, string>} sessionId → 他那句原话（本轮的 human 消息） */
  const pendingUser = new Map();

  /** 这一轮他说了什么（对话入口在 followup 之前调；旧栈记的 messages 也含 human） */
  function noteUserText(sessionId, text) {
    if (!sessionId) return;
    pendingUser.set(String(sessionId), String(text ?? ''));
  }

  /** 她这一轮是自己起的（xi-proactive 等在 followup 之前调） */
  function markSelfInitiated(sessionId) {
    if (!sessionId) return;
    pendingSelf.set(String(sessionId), now());
  }

  /** 取一次标记，顺带清掉过期的 */
  function consumeSelf(sessionId) {
    const at = pendingSelf.get(sessionId);
    pendingSelf.delete(sessionId);
    if (typeof at !== 'number') return false;
    return now() - at <= SELF_FLAG_TTL_MS;
  }

  /** 落一行（失败只 warn，绝不影响对话） */
  function append(doc) {
    const line = `${JSON.stringify(doc)}\n`;
    const file = path.join(dir, traceFileName(new Date(doc.ts)));
    chain = chain.then(async () => {
      try {
        await fs.mkdir(dir, { recursive: true });
        await fs.appendFile(file, line, 'utf8');
        written += 1;
      } catch (error) {
        failures += 1;
        log.warn?.(`trace 落盘失败：${String(error)}`);
      }
    });
    return chain;
  }

  /**
   * session/event 的入口。宿主每个事件的 `data.turn` 就是这一轮的号。
   * @param {{id?: string}} session
   * @param {any} event
   */
  function onEvent(session, event) {
    try {
      const sessionId = String(session?.id ?? '');
      if (!isTracedSession(sessionId)) return;
      const type = String(event?.type ?? '');
      const data = event?.data ?? {};
      const turn = Number(data?.turn ?? 0);
      const key = keyOf(sessionId, turn);

      if (type === 'turn/start') {
        const said = pendingUser.get(sessionId);
        pendingUser.delete(sessionId);
        /** @type {any[]} */
        const messages = [];
        if (typeof said === 'string' && said.trim()) {
          messages.push({ role: 'human', content: clampText(said) });
        }
        turns.set(key, {
          sessionId,
          turn,
          startedAt: Number(event?.time ?? now()),
          self: consumeSelf(sessionId),
          messages,
          /** @type {Map<string, string>} toolCallId → 工具名 */
          callNames: new Map(),
        });
        return;
      }

      if (type === 'turn/end') {
        const current = turns.get(key);
        if (!current) return;
        turns.delete(key);
        append({
          ts: new Date(current.startedAt).toISOString(),
          sessionId: current.sessionId.slice(0, 80),
          turnId: key.slice(0, 200),
          round: 0,
          internal: current.self === true,
          isGroup: current.sessionId.startsWith('xi-group-'),
          selfInitiated: current.self === true,
          messages: current.messages.slice(0, MAX_MESSAGES),
        });
        return;
      }

      const current = turns.get(key);
      if (!current) return;

      if (type === 'tool/call') {
        // 只登记「这个 callId 是什么工具」，真正的调用参数在 assistant/message 的 block 里
        if (data?.callId && data?.name) current.callNames.set(String(data.callId), String(data.name));
        return;
      }

      if (type === 'assistant/message') {
        if (current.messages.length >= MAX_MESSAGES) return;
        const blocks = data?.message?.content;
        const content = textOfBlocks(blocks);
        const reasoning = Array.isArray(blocks)
          ? blocks
              .filter((block) => block?.type === 'reasoning' && typeof block.text === 'string')
              .map((block) => block.text)
              .join('\n')
          : '';
        const toolCalls = Array.isArray(blocks)
          ? blocks
              .filter((block) => block?.type === 'tool-call')
              .map((block) => {
                if (block?.id) current.callNames.set(String(block.id), String(block.name ?? ''));
                return {
                  name: clampText(block?.name ?? '', 120),
                  args: clampText(block?.arguments ?? '', MAX_ARGS_CHARS),
                };
              })
          : [];
        /** @type {any} */
        const entry = { role: 'ai', content: clampText(content) };
        if (reasoning) entry.reasoning = clampText(reasoning, MAX_REASONING_CHARS);
        if (toolCalls.length > 0) entry.toolCalls = toolCalls;
        current.messages.push(entry);
        return;
      }

      if (type === 'tool/result') {
        if (current.messages.length >= MAX_MESSAGES) return;
        const message = data?.message ?? {};
        const name = message?.toolCallId ? current.callNames.get(String(message.toolCallId)) : '';
        /** @type {any} */
        const entry = { role: 'tool', name: clampText(name ?? '', 120), content: clampText(textOfBlocks(message.content)) };
        if (message?.isError === true) entry.isError = true;
        current.messages.push(entry);
      }
    } catch (error) {
      // 记 trace 这件事本身绝不能再抛
      log.warn?.(`trace 采集失败：${String(error)}`);
    }
  }

  return {
    dir,
    onEvent,
    markSelfInitiated,
    noteUserText,
    /** 等队列写完（测试 / 优雅退出用） */
    async flush() {
      await chain;
      return { written, failures };
    },
    /** 有多少轮还在内存里没落盘（排障用） */
    pendingTurns: () => turns.size,
    stats: () => ({ written, failures }),
  };
}