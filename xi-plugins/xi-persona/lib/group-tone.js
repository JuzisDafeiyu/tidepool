// @ts-check
/**
 * 群聊语气判定（从旧栈 `src/persona/group-tone.ts` 等价搬，GROUP_SELF 5.2）。
 *
 * 两条正则抓不到「被嘲、被无视、被围攻、被开黄腔」，而这些是群里最常见的委屈来源。
 * 这类判断本身是灰的，所以策略是：判不准的事交给慢变量（distress）——
 * 判错一次只是「心里有点难受」，几小时自己淡掉；真的被反复冒犯才会堆起来。
 */

function buildPrompt() {
  return `你在判断一句 QQ 群里的话，对群里的机器人女生「汐」是什么语气。
她正在跟这个人对话，这句话就是对她说的。

只输出一行，格式为：语气 或 语气+类型
语气只能取：warm / neutral / cold / hostile
- warm：夸她、认可她、主动接她的话、跟她聊得热闹
- neutral：普通聊天、问问题、开玩笑（没有恶意）
- cold：嫌弃、敷衍、阴阳怪气（「你这 bot 真没用」「行吧随便」）
- hostile：骂人、羞辱、开黄腔、明显的攻击

warm 时在后面加一个类型：praise（在夸她）/ reply（在接她的话）/ chat（聊得热闹）
如果这句话在说让人难过的事（生病、家里出事、倒霉），另起一个词 sad。

例子：
warm reply
warm praise
neutral
cold
hostile
neutral sad

只输出这些词，不要解释。`;
}

function buildInput(input) {
  const recent = String(input.recent ?? '').trim();
  const context = recent ? `【前几句】\n${recent.slice(-600)}\n\n` : '';
  return `${context}【最新这句】\n${input.speaker}：${String(input.text ?? '').slice(0, 500)}\n\n只输出那一行。`;
}

/** 解析成结构；看不懂就当 null（判不准的交给慢变量，别乱扣分） */
export function parseToneResult(raw) {
  const text = String(raw ?? '').toLowerCase();
  const tone = /\bhostile\b/.test(text)
    ? 'hostile'
    : /\bcold\b/.test(text)
      ? 'cold'
      : /\bwarm\b/.test(text)
        ? 'warm'
        : /\bneutral\b/.test(text)
          ? 'neutral'
          : null;
  if (!tone) return null;

  const warmth =
    tone === 'warm' ? (/\bpraise\b/.test(text) ? 'praise' : /\breply\b/.test(text) ? 'reply' : 'chat') : 'none';
  return { tone, warmth, sad: /\bsad\b/.test(text) };
}

export class GroupToneJudge {
  constructor(options) {
    this.callModel = options.callModel; // (messages) => Promise<string>（已只收 text-delta）
    this.logger = options.logger;
  }

  /** 判一句群友的话 */
  async judge(input) {
    try {
      const output = await this.callModel([
        { role: 'system', content: [{ type: 'text', text: buildPrompt() }] },
        { role: 'user', content: [{ type: 'text', text: buildInput(input) }] },
      ]);
      return parseToneResult(output);
    } catch (error) {
      // 判定失败就当没发生：宁可不判，也不要因为一次超时毁掉这一轮聊天
      this.logger?.debug?.(`群聊语气判定失败，跳过：${error instanceof Error ? error.message : error}`);
      return null;
    }
  }
}
