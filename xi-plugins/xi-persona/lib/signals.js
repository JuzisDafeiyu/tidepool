// @ts-check
/**
 * 心情信号：从一句话里听出「他在硬逼」「他在夸」「他说要睡了」「他在哄」。
 *
 * 从旧栈 `src/persona/signals.ts` + `src/plugins/chat.ts` 的常量等价搬过来。
 * 原则照旧：**宁可漏判，也不误判**——没听出来就当没发生，情绪自己会回归。
 *
 * 这里只做「听」，不做「记」；记由 MoodService 的 noteXxx 负责。
 */

/** 硬逼的口吻：「必须」「赶紧」「不许」「我让你」这类 */
const FORCE_PATTERN =
  /必须(?:得|要|给我)?|赶紧(?:去|弄|做|办|给我)?|立刻(?:去|弄|做|给我)?|马上(?:去|弄|做|给我)|不许|不准|别(?:废话|找借口|墨迹)|少废话|我让你(?:做|弄|去|干)|就现在(?:去|做|弄)?/;

/** 夸的口吻 */
const PRAISE_PATTERN =
  /(?:你|真|太|好)(?:真|太|好)?(?:可爱|厉害|聪明|棒|乖|贴心|有意思|能干)|喜欢你|爱死你|辛苦(?:你|啦)|干得好|做得好|真听话/;

/** 他说「要睡了 / 晚安」——记下时间，之后还冒出来才算数 */
const SLEEP_CLAIM_PATTERN = /(?:睡(?:觉)?了|晚安|去躺了|上床了|关电脑了)/;

/** 认真哄：认错 / 解释 / 陪一会儿 */
const SINCERE_COMFORT =
  /(?:对不起|抱歉|我错了|是我不好|我改|别生气|睡不着|失眠|骗你的|忍不住|陪你|哄你|不是故意|我解释|听我说)/;

/** 敷衍：「好了好了」「至于吗」——她听得出来，不消反而更气 */
const PERFUNCTORY_COMFORT = /(?:好了好了|行了行了|别闹|至于吗|小题大做|多大点事|算了算了)/;

/**
 * 这句话是不是在「让她干活」。
 *
 * 旧栈用 `PLAY_REQUEST_PATTERN` / `TASK_REQUEST_PATTERN` 判断；新栈还没有手机 / 电脑工具域，
 * 所以先用一个更窄的口径：明确指向她的请求。**窄一点好**——误判成「被硬逼」会平白记闷气。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function looksLikeWorkRequest(text) {
  return /帮我|替我|你去|你来|给我(?:弄|做|查|看|写|找|画)|去(?:弄|做|查|看|写|找)|把(?:这个|那个)给我/.test(
    String(text ?? ''),
  );
}

/** @param {string} text @param {boolean} isWorkRequest */
export function looksLikeForcedRequest(text, isWorkRequest) {
  if (!isWorkRequest) return false;
  return FORCE_PATTERN.test(String(text ?? ''));
}

/** @param {string} text */
export function looksLikePraise(text) {
  return PRAISE_PATTERN.test(String(text ?? ''));
}

/**
 * 一句话里同时能听出来的信号。
 *
 * `comfort` 只有 'sincere' / 'perfunctory'；两档都命中时按敷衍算（旧栈的顺序：
 * 「好了好了别闹」里也有「别」字，别被认真那档误吃）。
 *
 * @param {string} text
 * @returns {{ forced: boolean, praise: boolean, sleepClaim: boolean, comfort: '' | 'sincere' | 'perfunctory' }}
 */
export function detectReactions(text) {
  const raw = String(text ?? '');
  const forced = looksLikeForcedRequest(raw, looksLikeWorkRequest(raw));
  return {
    forced,
    // 旧栈是 else-if：被硬逼的那一轮不再算夸
    praise: !forced && looksLikePraise(raw),
    sleepClaim: SLEEP_CLAIM_PATTERN.test(raw),
    comfort: PERFUNCTORY_COMFORT.test(raw) ? 'perfunctory' : SINCERE_COMFORT.test(raw) ? 'sincere' : '',
  };
}