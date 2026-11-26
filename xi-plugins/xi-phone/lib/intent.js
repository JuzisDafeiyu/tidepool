// @ts-check
/**
 * 手机相关的话术判断（照旧栈 `src/phone/intent.ts` 等价搬迁）。
 *
 * 两个地方都要用：
 *   - 对话层：决定这一轮是不是「自由玩」、要不要收手；
 *   - 手机工具：喊停先于「回答手机提问」处理。
 *
 * 迁移期说明：旧栈先用模型判、规则只兜底；新栈 v1 只搬规则
 * （模型判意图要接 `ctx.llm`，等 xi-dialog 的意图模型那批再补，已登记待办）。
 * 规则顺序有意为之：停 > 退回 > 任务 > 玩 > 继续 > 闲聊；任务排在玩前面是硬要求。
 */

/** 「你自己玩会儿手机」这类请求：不是一次性任务，而是一段持续的玩耍 */
export const PLAY_REQUEST_PATTERN =
  /自己玩|自个玩|随便玩|随便看看|玩会(儿)?手机|玩一会(儿)?手机|玩手机|刷会(儿)?手机|刷一会(儿)?手机|刷会(儿)?视频|刷一会(儿)?视频|去玩吧|玩去吧|接着玩|继续玩|再玩|逛逛|逛一逛|继续逛|看帖子|刷帖子|刷帖/;

/** 明确让办一件事的请求：办完就该收尾 */
export const TASK_REQUEST_PATTERN =
  /帮我|帮忙|查一?下|查下|搜一?下|搜下|发一?条|发个|发给|转账|付款|下单|打电话|截图给我/;

/** 橘子明确喊停 */
export const PLAY_STOP_PATTERN =
  /别玩|不要玩|不许玩|不准玩|不用玩|不玩了|不玩这个|不玩手机|别再玩|别刷|不要刷|不刷了|别看了|停下|放下手机|收起手机|手机给我|关手机|关闭手机|关掉手机|关机|关屏幕|熄屏|退出游戏|退出这个|等一下|等等|稍等|暂停|停一下|先停|停了|停吧|别动|先别|停手/;

/** 解除「停手」的话 */
export const RESUME_PATTERN =
  /继续|接着|去吧|去弄|去改|去办|去搞|可以动|来吧|搞吧|弄吧|开始吧|恢复/;

/** 他要退回上一步 */
export const PLAY_BACK_PATTERN =
  /退回|退回去|退回来|退一步|返回上一步|回上一步|回到上一步|往回|刚才点错|点错了|撤销|撤掉|退一下/;

/**
 * 规则兜底：停 > 退回 > 任务 > 玩 > 继续 > 闲聊
 * @param {string} text
 * @param {{inGame?:boolean, phone?:'idle'|'playing'|'busy'}} [context]
 * @returns {'task'|'play'|'stop'|'resume'|'back'|'chat'}
 */
export function classifyPhoneIntentByRule(text, context) {
  if (PLAY_STOP_PATTERN.test(text)) {
    if (context?.inGame && GAME_TALK_PATTERN.test(text)) return 'chat';
    if (context?.phone === 'idle') return 'chat';
    return 'stop';
  }
  if (PLAY_BACK_PATTERN.test(text)) return 'back';
  if (TASK_REQUEST_PATTERN.test(text)) return 'task';
  if (PLAY_REQUEST_PATTERN.test(text)) return 'play';
  if (RESUME_PATTERN.test(text)) return 'resume';
  return 'chat';
}

/* ── 模型判定（旧栈 src/phone/intent.ts 等价搬迁） ───────────────────── */

/**
 * 意图分类的系统提示词（逐字搬旧栈）。
 * 一次只回一个词：成本低（maxTokens 十几），也不用解析 JSON。
 */
export const PHONE_INTENT_PROMPT = `判断他这句话对「手机」是什么意思，只回一个词，不要解释、不要标点：

任务 —— 让机器人用手机办一件具体的事，有明确终点（查余额、发一条消息、打开某应用、截图给我、改昵称）
玩 —— 让机器人自己用手机玩 / 逛 / 刷 / 随便看看，没有终点
停 —— 让机器人停下手机上的操作（别玩了、放下手机、关掉、等一下、先停）
继续 —— 让机器人接着刚才没做完的事（继续、去吧、可以动了、弄吧）
退回 —— 让机器人退回上一步（返回上一步、退回去、刚才点错了、撤销）
闲聊 —— 和手机无关，或者只是随口聊天

只从这六个词里选一个输出。`;

/**
 * 解析模型返回的意图。
 * 输出不像那几个词（乱码、解释、空）时返回 null，由调用方回退到规则。
 * @param {string} raw
 * @returns {'task'|'play'|'stop'|'resume'|'back'|'chat'|null}
 */
export function parseIntentAnswer(raw) {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z\u4e00-\u9fa5]/g, '');

  // 空、或者一长串解释：都算没听懂
  if (!value || value.length > 8) return null;

  if (/停|stop/.test(value) && !/不停|别停|没停/.test(value)) return 'stop';
  if (/退回|撤销|回上一|back|undo/.test(value) && !/不|别|没/.test(value)) return 'back';
  if (/任务|task|工作|work/.test(value) && !/不是|不算|非|没/.test(value)) return 'task';
  if (/玩|play|逛|刷/.test(value)) return 'play';
  if (/继续|接着|resume|continue|go/.test(value)) return 'resume';
  if (/闲聊|聊天|chat|无关/.test(value)) return 'chat';

  return null;
}

/**
 * 拼一段「此刻事实」给意图模型（旧栈同款）。
 *
 * 为什么要有它：光凭一句话，「把游戏退了」只能被塞进「停」，她会顺手把手机也放下。
 * 这里只摆事实 + 判断口径，不替她决定怎么做。
 * @param {{inGame?:boolean, phone:'idle'|'playing'|'busy'}|undefined} context
 * @returns {string}
 */
export function describePhoneIntentContext(context) {
  if (!context) return '';

  const phoneText =
    context.phone === 'playing' ? '正在自己玩' : context.phone === 'busy' ? '正在用手机办事' : '没在动';

  /** @type {string[]} */
  const facts = [];
  if (context.inGame !== undefined) {
    facts.push(`- ${context.inGame ? '你现在在 Minecraft 里（账号在线）' : '你现在不在游戏里'}`);
  }
  facts.push(`- 手机：${phoneText}`);

  return [
    '【此刻的事实（只用来判断这句话在说哪件事）】',
    ...facts,
    '判断口径：',
    '- 说的是游戏里的事（退游戏 / 下线 / 别挖了 / 别乱跑 / 站着 / 上号）→ 闲聊，这不是对手机说的；',
    '- 手机没在动（既没在玩、也没在办事）：只说「停 / 别动 / 等一下」这类不点名的话 → 闲聊，没有手机的事可停；',
    '- 明确提手机 / 屏幕 / App / 帖子 / 视频 / 点一下 → 按手机的事分类。',
  ].join('\n');
}

/** 明显在说游戏里的事（只在「她正在游戏里」时用来纠正误判） */
export const GAME_TALK_PATTERN =
  /我的世界|游戏|上号|上线|下线|退游|退服|挖|方块|矿|怪|血|坐标|角色|站着|别跑|别乱跑/i;