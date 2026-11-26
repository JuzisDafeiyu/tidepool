// @ts-check
/**
 * 倾诉通道（从旧栈 `src/persona/confide.ts` 等价搬，GROUP_SELF 6.1）。
 *
 * 群里让她不痛快了，她可以私聊找橘子，用自己的话说，不是告状。
 * 参照 failure 的冷却与小时上限，但不接 reportError——它接的是情绪事件。
 *
 * 三条底线（不设配额，只防打扰）：同一件事不重复说、连说自限 / 小时上限、免打扰时段不喊。
 */

function inQuietHours(hour, start, end) {
  if (start === end) return false;
  if (start <= end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export class ConfideVoice {
  constructor(options) {
    this.options = options; // { ownerQq, config, logger, mood, send, quietStartHour, quietEndHour }
    this.lastAt = 0;
    this.lastSource = '';
    this.window = 0;
    this.sentThisHour = 0;
  }

  /** 现在要不要开口（阈值只是「可能想说」，真正说不说看这一轮有没有生成出一句话） */
  shouldSpeak(source, now = new Date()) {
    const { config, ownerQq, mood } = this.options;
    if (!config?.confideEnabled || ownerQq <= 0) return false;

    const distress = mood?.distressLevel?.() ?? 0;
    if (distress < (config.confideThreshold ?? 50)) return false;

    // 同一件事不重复说
    const key = String(source ?? '').trim().slice(0, 40);
    if (key && key === this.lastSource) return false;

    const at = now.getTime();
    if (config.confideCooldownMs > 0 && at - this.lastAt < config.confideCooldownMs) return false;
    if (inQuietHours(now.getHours(), this.options.quietStartHour, this.options.quietEndHour)) return false;

    const hour = Math.floor(at / 3_600_000);
    if (this.window !== hour) {
      this.window = hour;
      this.sentThisHour = 0;
    }
    return config.confideMaxPerHour <= 0 || this.sentThisHour < config.confideMaxPerHour;
  }

  /** 把这句话私聊发出去；空话不发，失败只记日志，不影响聊天 */
  speak(input, now = new Date()) {
    const content = String(input?.text ?? '').trim();
    if (!content) return;

    this.lastAt = now.getTime();
    this.lastSource = String(input.source ?? '').trim().slice(0, 40);
    this.sentThisHour += 1;

    void this.options
      .send(this.options.ownerQq, content)
      .then(() => {
        this.options.logger?.info?.('群里受了点委屈，她私聊说了一句');
      })
      .catch(() => {
        /* errors 域未迁，发送失败只静默 */
      });
  }
}
