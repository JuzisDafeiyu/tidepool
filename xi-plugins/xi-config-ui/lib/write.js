// @ts-check
/**
 * 面板上的「写」——只有两种小动作：
 *   ① 待办：勾掉一条 / 删掉一条
 *   ② 日记：订正一行（错字、记错的）
 *
 * 为什么只做「校验 + 转交」，不在这里碰文件：
 *   - 待办、日记各自的 store 才是唯一权威——状态机、保留期、`_history` 备份、情绪与记忆的
 *     副作用都在那边。面板要是自己写一套，迟早出现「工具看到的和面板看到的不一样」。
 *   - 所以这里只把参数看住，真正的落盘还走 `xi-todo` / `xi-journal` 的 store。
 *
 * 别的一律只读：账本、喜好、能力、知识库要改，她用自己手里的工具改。
 */

/**
 * @param {string} kind
 * @param {any} body
 * @param {{todo?: any, journal?: any}} services
 * @returns {Promise<any>}
 */
export async function writeData(kind, body, services) {
  switch (kind) {
    case 'todo':
      return writeTodo(body, services?.todo);
    case 'journal':
      return writeJournal(body, services?.journal);
    default:
      throw new Error(`「${kind || '这一栏'}」是只读的`);
  }
}

/**
 * 待办：done / drop。
 * 走 service 上的 complete / discard（不是 store.done）——工具和面板必须同一条路，
 * 否则「面板勾掉」会漏掉那份开心和那条记忆。
 */
async function writeTodo(body, todo) {
  if (!todo) throw new Error('待办服务没起来（xi-todo 没装或没启用）');
  const action = String(body?.action ?? '');
  const id = String(body?.id ?? '').trim();
  if (!id) throw new Error('没说是哪一条待办');

  if (action === 'done') {
    const item = todo.complete ? await todo.complete(id) : todo.store?.done?.(id);
    if (!item) throw new Error(`没找到这条待办（${id}），可能已经做完或删掉了`);
    return { ok: true, kind: 'todo', action: 'done', id: item.id, title: item.title };
  }
  if (action === 'drop') {
    const item = todo.discard ? todo.discard(id) : todo.store?.drop?.(id);
    if (!item) throw new Error(`没找到这条待办（${id}）`);
    return { ok: true, kind: 'todo', action: 'drop', id: item.id, title: item.title };
  }
  throw new Error('待办只能「做完」或「删掉」');
}

/** 日记：按 time 找到那一行改。旧的一行 store 会先抄进 `_history/`，改错了能翻回来。 */
async function writeJournal(body, journal) {
  if (!journal?.store?.amend) throw new Error('日记服务没起来（xi-journal 没装或没启用）');
  const time = String(body?.time ?? '').trim();
  if (!time) throw new Error('没说是哪一条日记');

  /**
   * @type {{time: string, prev?: string, content?: string, mood?: string}}
   */
  const patch = { time };
  // prev = 打开编辑时看到的那句：同一秒写了两条时，用它认准是哪一行
  if (body?.prev !== undefined) patch.prev = String(body.prev);
  if (body?.content !== undefined) patch.content = String(body.content);
  if (body?.mood !== undefined) patch.mood = String(body.mood ?? '');

  const result = await journal.store.amend(patch);
  if (!result?.amended) throw new Error(result?.message ?? '没改成');
  return { ok: true, kind: 'journal', action: 'amend', entry: result.entry };
}