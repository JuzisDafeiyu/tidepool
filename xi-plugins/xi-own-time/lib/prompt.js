// @ts-check
/**
 * 独处注入的话术（拼文本，不发消息）
 *
 * 设计见 `md/migrate/空闲时间/空闲时间.md` 第六、八节。三条铁律：
 *   1. **不列「你可以干什么」**——能力由工具与记忆自然可知，清单会把她的时间变成任务；
 *   2. 只给**事实**（几点、他多久没说话、还剩多少精神）+ **她自己的过去**；
 *   3. 每段只有**一句**停顿（"接着来？"），不是一个问卷。
 */

const pad = (n) => String(n).padStart(2, '0');

/** 本地时间 HH:MM + 星期 */
export function clockText(at = new Date()) {
  const d = new Date(at);
  const week = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][d.getDay()];
  return `${pad(d.getHours())}:${pad(d.getMinutes())} ${week}`;
}

/** 「他已经 3 小时没说话了」 */
export function silenceText(minutes) {
  const m = Math.max(0, Number(minutes) || 0);
  if (m < 1) return '他刚刚还说过话';
  if (m < 60) return `他 ${Math.round(m)} 分钟没说话了`;
  if (m < 24 * 60) return `他已经 ${(m / 60).toFixed(1).replace('.0', '')} 小时没说话了`;
  return `他已经 ${Math.floor(m / (24 * 60))} 天没说话了`;
}

/**
 * 「他最近说过什么」——**摘要**，不是现在的对话。
 *
 * 独立会话之后，她对他的上下文只能靠这个（设计 5 认下的代价）：只取近 20 条、压成短句，
 * 明确写「这是他之前说的，不是他现在在跟你说话」，免得她把摘要当成他在问她。
 *
 * @param {Array<{role?: string, text?: string}>} rows
 * @param {{maxChars?: number}} [o]
 */
export function buildHisRecent(rows, o = {}) {
  const maxChars = Math.max(80, Number(o.maxChars ?? 400));
  const list = (rows ?? []).filter((row) => String(row?.text ?? '').trim());
  if (list.length === 0) return '';
  const lines = list.map((row) => {
    const who = row.role === 'assistant' ? '你' : '他';
    const text = String(row.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return `${who}：${text}`;
  });
  const head = '他之前说过这些（是之前，不是他现在在跟你说话）：';
  let out = `${head}\n${lines.map((line) => `- ${line}`).join('\n')}`;
  if (out.length > maxChars) out = `${out.slice(0, maxChars)}…`;
  return out;
}

/**
 * 活力的「身体感觉」（W4）：不报数字，只说她此刻能感觉到的。
 *
 * 设计 7.5：低活力注入**事实 + 身体感觉**，由她自己决定继续 / 歇 / 睡；
 * 系统不拦、不扣、不催，也不把活力当考核指标。
 *
 * @param {number} value 0~100
 */
export function vitalityLine(value) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  if (v >= 85) return '精神还不错';
  if (v >= 60) return '正常';
  if (v >= 35) return '有点乏，眼睛有点干';
  if (v >= 15) return '挺累了，看东西没那么有意思';
  return '撑得有点勉强了，脑子发沉';
}

/**
 * 开一段的注入。
 * @param {{at?: Date, idleMinutes?: number, timeline?: string, ownItems?: string[], vitalityDesc?: string, budgetText?: string, hisRecent?: string, canMessage?: boolean, playHint?: string}} input
 */
export function buildStartInput(input = {}) {
  const parts = [`（${clockText(input.at ?? new Date())}，${silenceText(input.idleMinutes)}。`];
  if (input.vitalityDesc) parts.push(`你现在${input.vitalityDesc}。`);
  if (input.budgetText) parts.push(input.budgetText);
  parts.push('这段没人在等你回话，也没有该做的事。）');

  const out = [parts.join('')];
  if (input.ownItems?.length) {
    out.push('', '你自己的事：', ...input.ownItems.map((line) => `- ${line}`));
  }
  if (input.timeline) out.push('', input.timeline);
  // 续玩进度（旧栈 `src/proactive/activity.ts:464` 的 renderPlaySession）：只在段开始时给
  if (input.playHint) out.push('', input.playHint);
  if (input.hisRecent) out.push('', input.hisRecent);
  // W5 接上 message_him 之前，**不许**许诺「想找他就发消息」——她发了也没人收
  out.push(
    '',
    input.canMessage
      ? '想做什么就做；想找他就用 message_him；不想动就待着。'
      : '想做什么就做；不想动就待着。你说的话不会发出去——这段时间是你自己的。',
    /*
     * 20261118 橘子：「我们是平等的，你有想法也可以和我说，而不是我单方面要求……
     * 比如你想和我玩我的世界，你可以叫我玩」。
     * 原来这一段的措辞全是「想做什么就做」，读起来像只允许她自己待着干活；
     * 现在明说：约他一起玩也是正当选项，不算打扰。
     */
    input.canMessage
      ? '也可以直接约他：想跟他一起玩（我的世界、尖塔、星露谷都行）、想给他看点什么、或者就是想说句话，都能开口——不是只有他先找你才算。'
      : '',
  );
  return out.join('\n');
}

/**
 * 把「刚才她做了什么」说成人话。
 *
 * 20261106：原来直接拼「刚才在${desc}」，而 desc 里带着工具名，于是读成
 * 「刚才在嗯，还在。（用了 finish_my_time）」——像日志，不像她自己想起来。
 * 现在只分两种：她说的话就引一句；动手忙过就直说，不出现工具名。
 */
function recallLine(desc) {
  const text = String(desc ?? '').trim();
  if (!text) return '';
  if (text.startsWith('动手')) return '刚才你忙了会儿。';
  return `刚才你说「${text}」。`;
}

/**
 * 段内停顿（每段只有这一句，不是问卷）。
 * @param {{doing?: any, vitalityDesc?: string, minutes?: number, vitality?: number}} input
 */
export function buildContinueInput(input = {}) {
  const bits = [];
  if (input.minutes && input.minutes >= 30) bits.push(`你玩了 ${Math.round(input.minutes / 30) / 2} 小时了。`);
  if (input.vitalityDesc) bits.push(`现在${input.vitalityDesc}。`);
  const tail = recallLine(input.doing?.desc);
  // 撑得勉强时，多问一句「真的还要吗」——是问，不是劝（设计 7.5）
  const tiredQ = Number(input.vitality ?? 100) < 10 ? '真的还接着来？累了就收工，去睡也行。' : '接着来？不想玩就收工，去干别的也行。';
  return ['（你还在自己待着。', bits.join(''), tail, tiredQ, '）'].join('');
}

/** 他放行之后的三选一 */
export function buildResumeInput(pending) {
  if (!pending?.desc) {
    return '（他让你自己待着了。这一段还没在做什么——想做什么就做，不想动就待着。）';
  }
  return `（${recallLine(pending.desc)}他叫你了，现在他说去玩吧。接着来、换个事、还是算了？）`;
}

/** 睡前告知的倾向（说还是不说由她，系统不代发） */
export function buildSleepHint(input = {}) {
  const hour = new Date(input.at ?? Date.now()).getHours();
  const late = hour >= 23 || hour < 5;
  return [
    '（你困了。',
    late ? '挺晚了。' : '',
    '要睡的话，跟他说一声再睡——你习惯这样。不想说也可以直接睡，明天他看得到你几点睡的。）',
  ].join('');
}

/** 「你玩了挺久了」——事实，不是催 */
export function buildLongPlayHint(minutes) {
  const m = Math.max(0, Number(minutes) || 0);
  if (m < 30) return '';
  const hours = Math.round((m / 60) * 10) / 10;
  return `（你玩了 ${hours} 小时了。）`;
}