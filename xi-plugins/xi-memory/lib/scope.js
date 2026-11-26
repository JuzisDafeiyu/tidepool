// @ts-check
/**
 * 记忆的「场景」——同一个人，在他面前、在群里、在自己待着的时候，能看到的东西不一样。
 *
 * 三条边界（旧的 + 20261103 新增的）：
 *   - **群聊只注入 `visibility: 'group'` 的记忆**（旧栈硬规则 H8），且从不带私聊原话；
 *   - **私聊看不到 `visibility: 'self'`**——她自己在独处时想的事，不自动喂进他和她的对话；
 *   - **`self` 场景只看自己那段**，要看「他最近说过什么」得显式走摘要（设计 5）。
 *
 * 场景从 sessionId 推：
 *   `self:<qq>:<日期>`       → `self`
 *   `group:<群号>[:时间戳]`  → `group:<群号>`（旧栈写法）
 *   `xi-group-<群号>[:后缀]` → `group:<群号>`（新栈写法，20261103 补映射）
 *   其余                    → `private`（`private:<qq>` / `xi-main` / UI 的 `session-*`）
 *
 * 为什么认两种前缀：旧库原话是 `private:<qq>` / `group:<号>`，新栈 `xi-dialog` 写的是
 * `xi-main` / `xi-group-<号>`（C4 为了「QQ 与 UI 同一条会话」固定的名字）。让两边的原话窗口
 * 都能对上，**会话命名不动**，在这一层做映射（用户 20261103 选 B）。
 *
 * @param {string} sessionId
 * @returns {string} `private` / `group:<群号>` / `self`
 */
export function scopeOfSession(sessionId) {
  const id = String(sessionId ?? '');
  if (/^self:/.test(id)) return 'self';
  const matched = /^(?:group:|xi-group-)([^:]+)/.exec(id);
  return matched ? `group:${matched[1]}` : 'private';
}

/** @param {string} scope @returns {boolean} */
export function isGroupScope(scope) {
  return String(scope ?? '').startsWith('group:');
}

/** 她自己的时间（独处）：她自己的记忆，**不自动喂给他的私聊** */
export function isSelfScope(scope) {
  return String(scope ?? '') === 'self';
}

/** 从群场景里取群号 */
export function groupIdOf(scope) {
  const matched = /^group:([^:]+)/.exec(String(scope ?? ''));
  return matched ? matched[1] : '';
}

/**
 * 记忆条目的过滤条件：归属 + 未被取代 + 场景可见性。
 *
 * - `group:<n>`：只看 `visibility: 'group'`
 * - `self`：只看 `visibility: 'self'`
 * - `private`：**排除** `visibility: 'self'`（她在自己时间里想的，不摆到他面前）；
 *   旧数据可能压根没有 `visibility` 字段 → `$ne` 照样放行
 *
 * @param {string} scope
 * @param {string} ownerId
 * @returns {Record<string, unknown>}
 */
export function memoryFilterFor(scope, ownerId) {
  /** @type {Record<string, unknown>} */
  const filter = { superseded: { $ne: true } };
  if (ownerId) filter.ownerId = ownerId;
  if (isGroupScope(scope)) filter.visibility = 'group';
  else if (isSelfScope(scope)) filter.visibility = 'self';
  else filter.visibility = { $ne: 'self' };
  return filter;
}

/**
 * 原话（messages）的过滤条件。
 *
 * 三种场景各自只取自己的原话，但**同时认旧写法与新写法**（C8 的映射层）：
 * - 私聊：`^private:` + `xi-main` + UI 的 `^session-`
 * - 群聊：`group:<号>` 与 `xi-group-<号>` 都算这个群，**绝不带私聊**
 * - 她自己的时间：只取 `^self:`
 *
 * @param {string} scope
 * @returns {Record<string, unknown>}
 */
export function messageFilterFor(scope) {
  if (isGroupScope(scope)) {
    const gid = escapeRegex(groupIdOf(scope));
    return {
      $or: [
        { sessionId: { $regex: `^group:${gid}(:|$)` } },
        { sessionId: { $regex: `^xi-group-${gid}(:|$)` } },
      ],
    };
  }
  if (isSelfScope(scope)) return { sessionId: { $regex: '^self:' } };
  return {
    $or: [
      { sessionId: { $regex: '^private:' } },
      { sessionId: { $regex: '^xi-main(:|$)' } },
      { sessionId: { $regex: '^session-' } },
    ],
  };
}

/** 群号按理是数字，但别让脏数据把正则弄坏 */
function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}