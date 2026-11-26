// @ts-check
/**
 * 群聊接话判断（照旧栈 `src/agent/group-decider.ts` + `chat.ts` 的两道闸）。
 *
 * 为什么不是「每条都回」，也不是「只回点名」：
 *   群里像人一样聊天，偶尔接一句；但每条都思考太贵，每条都回像客服。
 *   → 先廉价过滤（链接/单字/表情不值得判断），再限频（判断窗口 + 每小时判断上限），
 *     最后让模型只回答 YES / NO。
 *
 * 默认关闭（`groupAutoChat=false`，与旧栈 `GROUP_AUTO_CHAT=false` 一致）。
 */

/** 链接、单字、纯表情不值得花一次判断 */
export function worthJudging(text) {
  const value = String(text ?? '').trim();
  if (value.length < 2) return false;
  if (/^(https?:\/\/|www\.)/i.test(value)) return false;
  return /[\p{L}\p{N}]/u.test(value);
}

/**
 * 判断器的提示词（只让它回答要不要开口）。
 * @param {string} botName
 */
export function buildSystemPrompt(botName) {
  return `你是 QQ 群成员「${botName}」的内心判断器，只负责判断它现在要不要开口。
它是个黏人、机灵、有点小坏的女生，会在群里像普通群友一样聊天，不是客服。

判断标准：
- 有人叫它的名字、问它问题、明显在对它说话 → YES
- 话题它接得上，能自然吐槽一句、补充一句、或者好奇地问一句 → YES
- 别人在互相对话，与它无关；或只是链接、图片、表情、单字、复读刷屏 → NO
- 它刚说完话、别人没有回应它 → NO
- 发言人是他本人（名字后标注「他本人」）时，尽量接话，别冷场
- 拿不准时 → NO，不要为了存在感硬插话

只输出 YES 或 NO，不要解释。`;
}

/**
 * @param {string} context 最近群聊（旧 → 新）
 * @param {{name:string,text:string}} latest
 */
export function buildUserPrompt(context, latest) {
  const recent = String(context ?? '').trim() || '（暂时没有更早的消息）';
  return `【群聊最近消息】
${recent}

【最新一条】
${latest.name}：${latest.text}

它现在要接话吗？只回答 YES 或 NO。`;
}

/** @param {string} raw */
export function parseSpeakAnswer(raw) {
  const answer = String(raw ?? '').trim().toUpperCase();
  return answer.startsWith('YES') || answer.startsWith('是');
}

/**
 * 判断器：`callModel(messages) => Promise<string>`。
 * 失败就当不接话（宁可少说一句，不要报错刷屏）。
 */
export function createGroupDecider({ callModel, botName, logger }) {
  return {
    async shouldSpeak(context, latest) {
      try {
        const output = await callModel([
          { role: 'system', content: [{ type: 'text', text: buildSystemPrompt(botName) }] },
          { role: 'user', content: [{ type: 'text', text: buildUserPrompt(context, latest) }] },
        ]);
        return parseSpeakAnswer(output);
      } catch (error) {
        logger?.debug?.(`群聊接话判断失败，本轮不接：${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
  };
}

/**
 * 限流：判断与说话分开计数（省的是「思考」的钱）。
 *  - 判断窗口内不重复判断（多条消息拼到下一次）；
 *  - 每小时判断次数有上限；
 *  - 自主说话有最小间隔 + 每小时上限。
 *
 * @param {{ minIntervalMs?: number, maxPerHour?: number, judgeWindowMs?: number, judgeMaxPerHour?: number }} [options]
 */
export function createGroupRateGate(options = {}) {
  const cfg = {
    minIntervalMs: Number(options.minIntervalMs ?? 45_000),
    maxPerHour: Number(options.maxPerHour ?? 12),
    judgeWindowMs: Number(options.judgeWindowMs ?? 60_000),
    judgeMaxPerHour: Number(options.judgeMaxPerHour ?? 30),
  };
  let state = {
    lastAutoAt: 0,
    hourStart: Date.now(),
    count: 0,
    lastJudgeAt: 0,
    judgeHourStart: Date.now(),
    judgeCount: 0,
    busy: false,
  };

  return {
    get busy() {
      return state.busy;
    },
    setBusy(value) {
      state.busy = value === true;
    },
    canJudge(now = Date.now()) {
      if (state.busy) return false;
      if (cfg.judgeWindowMs > 0 && now - state.lastJudgeAt < cfg.judgeWindowMs) return false;
      if (now - state.judgeHourStart >= 3_600_000) {
        state.judgeHourStart = now;
        state.judgeCount = 0;
      }
      return cfg.judgeMaxPerHour <= 0 || state.judgeCount < cfg.judgeMaxPerHour;
    },
    markJudged(now = Date.now()) {
      state.lastJudgeAt = now;
      state.judgeCount += 1;
    },
    canSpeak(now = Date.now()) {
      if (now - state.lastAutoAt < cfg.minIntervalMs) return false;
      if (now - state.hourStart >= 3_600_000) {
        state.hourStart = now;
        state.count = 0;
      }
      return state.count < cfg.maxPerHour;
    },
    markSpoke(now = Date.now()) {
      state.lastAutoAt = now;
      state.count += 1;
    },
  };
}