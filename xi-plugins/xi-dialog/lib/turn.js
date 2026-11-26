// @ts-check
/**
 * 本轮会话上下文（`xiTurn`）
 *
 * 旧栈有 `currentTurn()` —— 工具层靠它知道「这句话是谁发的、私聊还是群、这条消息带没带图」。
 * 新栈之前没有，所以画图的权限门、表情包的「只收他让存的那张」都没法接。
 *
 * 这里只做**最小的一件事**：消息进来时写入，这一轮结束（发完回复 / 报错）就清空。
 * 不缓存历史、不做判断——它只是「此刻正在处理哪条消息」的一张便签。
 *
 * 注意：清空放在 `finally` 里。如果忘了清，下一条消息的工具会看到上一条的上下文，
 * 那就是「他随口一句」被当成「他刚要求过」——正是权限门要防的事。
 */

/**
 * @typedef {{sessionId:string, speakerQq:number, isGroup:boolean, groupId?:number, userText:string, images?:string[], imageRefs?:any[], at:number}} Turn
 */

export function createTurnContext() {
  /** @type {Turn|null} */
  let current = null;

  return {
    /** 开始一轮（返回写入的副本，方便日志） */
    set(input) {
      current = {
        sessionId: String(input?.sessionId ?? ''),
        speakerQq: Number(input?.speakerQq ?? 0),
        isGroup: input?.isGroup === true,
        ...(input?.groupId !== undefined ? { groupId: Number(input.groupId) } : {}),
        userText: String(input?.userText ?? ''),
        ...(Array.isArray(input?.images) && input.images.length > 0 ? { images: input.images.slice() } : {}),
        // 宿主附件的 durable 引用（改图要按它取回字节；`images` 是本地路径，降级时才用）
        ...(Array.isArray(input?.imageRefs) && input.imageRefs.length > 0 ? { imageRefs: input.imageRefs.slice() } : {}),
        at: Date.now(),
      };
      return { ...current };
    },

    /** 读当前这一轮；没有就 null（工具层据此回「现在没法做」） */
    get() {
      return current
        ? { ...current, ...(current.images ? { images: current.images.slice() } : {}), ...(current.imageRefs ? { imageRefs: current.imageRefs.slice() } : {}) }
        : null;
    },

    /** 这一轮结束：必须调 */
    clear() {
      current = null;
    },

    /** 排障用：这一轮开了多久 */
    age() {
      return current ? Date.now() - current.at : null;
    },
  };
}