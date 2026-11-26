// @ts-check
/**
 * 睡觉状态（从旧栈 `src/sleep/state.ts` 等价搬）。
 *
 * 她主动睡一觉：睡着期间「不算被冷落」（mood.drift 用它），
 * 醒来按实际睡眠时长给一点正向情绪（一天最多一次、幅度小、不扣分）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 叫醒指令（本地判定，不调模型） */
const WAKE_PATTERN = /(?:醒醒|起床|别睡了|醒一醒|起来)/;

function dayKey(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function createSleepService(file, logger) {
  let state = { wakeAt: null, reason: '', startedAt: null, lastEmotionDay: null };
  let justWoke = null;

  async function persist() {
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
      await rename(tmp, file);
    } catch {
      /* 落盘失败不影响内存状态 */
    }
  }

  async function init() {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (parsed && typeof parsed.wakeAt === 'string') {
        state.wakeAt = parsed.wakeAt;
        state.reason = String(parsed.reason ?? '');
        state.startedAt = typeof parsed.startedAt === 'string' ? parsed.startedAt : null;
      }
      if (parsed && typeof parsed.lastEmotionDay === 'string') {
        state.lastEmotionDay = parsed.lastEmotionDay;
      }
    } catch {
      /* 没有文件 / 解析失败：当没在睡 */
    }
  }

  function sleptMinutes(startedAt, until) {
    if (!startedAt) return 0;
    const start = Date.parse(startedAt);
    if (!Number.isFinite(start) || start > until) return 0;
    return Math.round((until - start) / 60_000);
  }

  return {
    init,
    isSleeping(now = Date.now()) {
      if (!state.wakeAt) return false;
      const wake = Date.parse(state.wakeAt);
      if (!Number.isFinite(wake)) return false;
      if (now >= wake) {
        const minutes = sleptMinutes(state.startedAt, wake);
        if (minutes > 0) justWoke = { minutes };
        state = { ...state, wakeAt: null, reason: '', startedAt: null };
        void persist();
        return false;
      }
      return true;
    },
    isWakeCommand(text) {
      return WAKE_PATTERN.test(String(text));
    },
    wake(reason = '被叫醒') {
      const minutes = sleptMinutes(state.startedAt, Date.now());
      if (minutes > 0) justWoke = { minutes };
      state = { ...state, wakeAt: null, reason, startedAt: null };
      void persist();
    },
    goSleep(minutes, maxMinutes, reason) {
      const safe = Math.max(1, Math.min(Math.floor(minutes), Math.max(1, maxMinutes)));
      const now = Date.now();
      state = { ...state, wakeAt: new Date(now + safe * 60_000).toISOString(), reason, startedAt: new Date(now).toISOString() };
      void persist();
    },
    getState() {
      return state;
    },
    takeWakeReport() {
      const report = justWoke;
      justWoke = null;
      return report;
    },
    claimWakeEmotion(now = Date.now()) {
      const day = dayKey(new Date(now));
      if (state.lastEmotionDay === day) return false;
      state.lastEmotionDay = day;
      void persist();
      return true;
    },
  };
}
