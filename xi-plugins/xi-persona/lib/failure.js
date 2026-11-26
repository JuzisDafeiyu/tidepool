// @ts-check
/**
 * 失败主动汇报（从旧栈 `src/persona/failure.ts` 等价搬，AGENCY 2.4「有态度的失败」）。
 *
 * 事情没弄成，不是内部记一笔日志就完事：她会私聊过来说「这个没弄成，卡在 XX，你来看看」。
 * 要的是让他修，不是自己憋着，也不是编一句「已经好了」。
 *
 * 约束只有两条（防刷屏底线，不参与「她想不想说」）：
 *   - 同一类失败冷却一段时间只说一次
 *   - 一小时最多说几次（0 = 不限，靠冷却兜底）
 */

/** 模块名 → 人话（她不会说「component=image」） */
const COMPONENT_LABELS = {
  agent: '跟你说话',
  tools: '上网查东西',
  proactive: '主动找你',
  phone: '手机上那事',
  pc: '电脑上那事',
  dsh: 'dsh 那边那事',
  image: '画画',
  skill: '那个技能',
  voice: '声音',
  onebot: 'QQ 连接',
  memory: '记东西',
  db: '记东西',
  persona: '我自己',
  process: '我自己',
  minecraft: '在服务器里玩',
  spire: '玩杀戮尖塔',
  stardew: '玩星露谷',
  selfupdate: '改我自己',
};

export class FailureVoice {
  constructor(options) {
    this.options = options; // { ownerQq, config, logger, mood, send }
    this.lastAt = new Map();
    this.window = 0;
    this.sentThisHour = 0;
  }

  /** 收到一条错误上报：值得说就私聊说一句。同步返回，发送在后台，异常不影响上报流程 */
  notify(input) {
    const { config, ownerQq } = this.options;
    if (!config?.enabled || ownerQq <= 0) return;
    // warn 级别的不喊：那是「有点不对」，不是「没弄成」
    if ((input.level ?? 'error') === 'warn') return;
    if (!config.components?.has?.(input.component)) return;

    const now = Date.now();
    const key = `${input.component}:${input.event}`;
    const last = this.lastAt.get(key) ?? 0;
    if (now - last < (config.cooldownMs ?? 0)) return;

    const hour = Math.floor(now / 3_600_000);
    if (this.window !== hour) {
      this.window = hour;
      this.sentThisHour = 0;
    }
    if (config.maxPerHour > 0 && this.sentThisHour >= config.maxPerHour) return;

    this.lastAt.set(key, now);
    this.sentThisHour += 1;

    // 干砸了她自己也会烦
    this.options.mood?.noteFailure?.();

    const content = this.compose(input);
    void this.options
      .send(ownerQq, content)
      .then(() => {
        this.options.logger?.info?.(`已把失败告诉他：${key}`);
      })
      .catch(() => {
        // errors 域未迁，发送失败只静默（不影响上报流程）
      });
  }

  /**
 * 把异常原文变人话（橘子 20261106 裁决 R3）。
 *
 * 旧做法直接把 `input.message` 截 120 字贴过来，于是他收到的是
 * 「卡在：Error: fetch failed at D:\...\xxx.js:12:3」——她的语气里混了一段栈。
 * 这里只做四件事，不猜原因：去类名前缀 → 常见错误码换人话 → 去栈与路径 → 纯英文长串给泛化。
 */
humanizeDetail(raw) {
  let text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '没说清是什么原因';

  // 1. 去掉异常类名前缀（Error / TypeError / FetchError…）
  text = text.replace(/^([A-Za-z_$][\w$]*Error|Error)\s*:\s*/, '');

  // 2. 常见错误码 → 人话（只换她真遇到过的那些，不硬凑）
  /** @type {Array<[RegExp, string]>} */
  const KNOWN = [
    [/ENOENT|no such file|找不到指定文件|找不到文件/i, '找不到那个文件'],
    [/ECONNREFUSED|ECONNRESET|fetch failed|没连上|connection refused/i, '没连上那边'],
    [/ETIMEDOUT|timed? ?out|超时/i, '等太久没回应'],
    [/EACCES|EPERM|permission denied|拒绝访问/i, '没有权限动它'],
    [/ENOSPC|no space left/i, '磁盘满了'],
    [/ERR_INVALID_URL|Invalid URL/i, '地址不对'],
    [/429|rate limit|频率/i, '被那边限流了'],
  ];
  for (const [re, human] of KNOWN) if (re.test(text)) return human;

  // 3. 去掉栈与绝对路径（`at foo (D:\...)`、`D:\a\b.js:1:2`、`/usr/...`）
  text = text
    .replace(/\s+at\s+\S+.*$/, '')
    .replace(/[A-Za-z]:\\[^\s]+/g, '')
    .replace(/(^|\s)\/[^\s]*\/[^\s]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 4. 还是纯英文符号串（没有中文）就别硬贴：给一句泛化
  if (text && !/[\u4e00-\u9fa5]/.test(text)) {
    return text.length > 40 ? '出了个我不太看得懂的问题' : text;
  }

  return text.slice(0, 80) || '没说清是什么原因';
}

/** 拼一句人话：哪件事没弄成、卡在什么地方、让他来看 */
  compose(input) {
    const label = COMPONENT_LABELS[input.component] ?? '有件事';
    const detail = this.humanizeDetail(input.message);
    return `「${label}」这个没弄成，卡在：${detail}${detail.endsWith('。') ? '' : '。'}你来看看？`;
  }
}
