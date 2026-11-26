// @ts-check
/**
 * 「这段提示只给我（汐）看」的判断。
 *
 * 为什么需要：xi-* 插件挂在 profile 层，注册的 systemPrompt 段是**全局**的——
 * 于是子智能体（用宿主 standard preset）也会看到【在杀戮尖塔里】【你的手机】这些
 * 只属于我的运行时段。20261125 橘子定：「子智能体只留干活的部分，其他的都没必要加」。
 *
 * 做法：这些段的 text 是每轮求值的函数，拿得到 context（含 agent.session）。
 * 只在「这是我的会话」时返回正文，否则返回空串——空段会被组装丢掉。
 *
 * 「我的会话」的判据（见 xi-context/lib/scope.js 的老规则，这里放宽到 xi- 开头）：
 *   xi-*、session-*（dsh UI 会话）、private:<ownerQq>
 * 子 agent 的 session id 是 uuid，落不进这些前缀 → 判为不是我。
 *
 * 拿不到 session id 时按「是我」处理：宁可多给一段，也不要把自己的东西误删。
 */

/**
 * @param {{ agent?: { session?: { id?: unknown } } }} [context]
 * @returns {boolean}
 */
export function isMineAgent(context) {
  const id = String(context?.agent?.session?.id ?? '').trim();
  if (!id) return true;
  if (id.startsWith('xi-')) return true;
  if (id.startsWith('session-')) return true;
  if (id.startsWith('private:')) return true;
  return false;
}

/**
 * 包一层：不是我的会话就返回空串（其余参数原样透传）。
 *
 * @template {Record<string, any>} T
 * @param {(context: any) => unknown} text
 * @param {T} options
 * @returns {T & { text: (context: any) => unknown }}
 */
export function onlyMine(text, options) {
  const original = typeof text === 'function' ? text : () => text;
  return {
    ...options,
    text: (context) => (isMineAgent(context) ? original(context) : ''),
  };
}