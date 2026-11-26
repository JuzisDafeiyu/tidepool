// @ts-check
/**
 * 开机提示（等价搬自旧栈 `src/play/startup.ts`，19.11）
 *
 * 她醒过来要知道的三件事：
 *   1. **为什么重启**（self-update / crash / manual / signal / 不知道）
 *   2. **刚才在做什么**（玩到哪了 / 他派的活做到哪）
 *   3. **还有什么没做**（待办，只摆事实，不催）
 *
 * 为什么是个「取一次就清空」的单例：这些数据启动时就有，但要等她**下一次开口**才该出现。
 * 只说一次——不能变成每轮汇报。
 *
 * **只陈述事实，不加「你该……」**：想不想接着做由她自己定。这是初衷那条线，别在这里破。
 */

/**
 * 「为什么重启」翻成她自己的话
 * @param {{ source?:string, reason?:string } | null | undefined} restart
 */
export function restartSentence(restart) {
  const source = restart?.source ?? '';
  const reason = (restart?.reason ?? '').trim();

  switch (source) {
    case 'self-update':
      return '你刚改完代码，重启生效了。';
    case 'crash':
      return '刚才崩了一下，系统把你拉起来了。';
    case 'manual':
      return '他把你重启了。';
    case 'signal':
      return '进程被停了一下，现在你又起来了。';
    case 'unknown':
      return '上次为什么重启没记下来，反正你现在醒了。';
    default:
      return reason && reason !== '手动重启' ? `上次是这么停的：${reason}。` : '你刚重启过。';
  }
}

/**
 * 停机认知：按「停机时长 + 当前时段」给一句事实，解释「为什么这么久没说话」。
 *
 * 只给事实让她自己组织语言；不预设「他一定在 / 一定不在」，也不写委屈话术。
 * 停机 < 4h 属于正常，不用解释。
 *
 * @param {number|undefined} downMinutes
 * @param {Date} now
 */
export function downtimeNotice(downMinutes, now) {
  if (!downMinutes || downMinutes < 4 * 60) return '';

  const day = now.getDay();
  const weekend = day === 0 || day === 6;
  const hour = now.getHours();

  let fact;
  if (!weekend && hour >= 18 && hour <= 23) {
    fact = '现在是晚上，他大概是下班回来了。';
  } else if (!weekend && hour >= 0 && hour < 8) {
    fact = '现在是半夜，他也睡了。';
  } else {
    // 周末、或工作日白天（不该开机却开了）→ 不猜
    fact = '你隔了一阵才回来。';
  }
  return `【你刚醒】${fact}`;
}

/**
 * 拼成一段话。顺序：重启原因 → 停机认知 → 刚才在做（doing）→ 还没做。
 * 一条都没有时返回空串（不产生「你重启了」这种没信息量的噪声）。
 *
 * @param {{ restart?:any, downtimeMinutes?:number, play?:string, task?:string, todo?:string }} input
 * @param {Date} [now]
 */
export function buildStartupNotice(input, now = new Date()) {
  /** @type {string[]} */
  const blocks = [];

  if (input.restart) blocks.push(`【你重启了】${restartSentence(input.restart)}`);

  const downtime = downtimeNotice(input.downtimeMinutes, now);
  if (downtime) blocks.push(downtime);

  const doing = [input.play, input.task].filter((item) => Boolean(item && String(item).trim()));
  if (doing.length > 0) blocks.push(`【你刚才在做】\n${doing.join('\n')}`);

  if (input.todo && input.todo.trim()) blocks.push(`【还没做的】\n${input.todo.trim()}`);

  if (blocks.length === 0) return '';

  blocks.push('醒过来别急着汇报：这些你心里有数就行，接着做还是放下由你定；他问起再说。');
  return blocks.join('\n\n');
}

/** 单例：算好放着，下一次开口取走（取过就清空） */
export function createStartupNotice() {
  let pending = '';
  return {
    set(text) {
      pending = String(text ?? '').trim();
    },
    take() {
      const text = pending;
      pending = '';
      return text;
    },
    peek() {
      return pending;
    },
  };
}