// @ts-check
/**
 * 「他说在忙」的主动抑制窗（从旧栈 `src/persona/owner-busy.ts` 等价搬）。
 *
 * 口径（20261030 改）：这个窗**不再压她开口**——他说在忙，她有事照样说，
 * 一句两句说完放着。窗口只用来放慢节奏 + 让 mood 的「被冷落」不算数。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function createOwnerBusyService(file, logger) {
  let state = { until: 0, reason: '', setAt: 0 };
  let writeTimer = null;

  async function persist() {
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
      await rename(tmp, file);
    } catch (error) {
      logger?.warn?.(`「他在忙」状态落盘失败：${error instanceof Error ? error.message : error}`);
    }
  }

  function scheduleWrite() {
    if (writeTimer) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      void persist();
    }, 800);
    writeTimer.unref?.();
  }

  async function init() {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      const until = typeof parsed.until === 'number' ? parsed.until : 0;
      if (until > Date.now()) {
        state = {
          until,
          reason: String(parsed.reason ?? ''),
          setAt: typeof parsed.setAt === 'number' ? parsed.setAt : 0,
        };
        logger?.info?.(`他还在忙：还有 ${Math.ceil((until - Date.now()) / 60_000)} 分钟（节奏放慢，不按住她开口）`);
      }
    } catch {
      /* 没有文件 / 解析失败：当没在忙 */
    }
  }

  return {
    init,
    isOwnerBusy(now = Date.now()) {
      return state.until > now;
    },
    noteOwnerBusy(minutes = 30, reason = '') {
      const now = Date.now();
      const until = now + Math.max(1, minutes) * 60_000;
      if (until <= state.until) return;
      state = { until, reason, setAt: now };
      logger?.info?.(`他说在忙：${minutes} 分钟内节奏放慢（有话照样说；到 ${new Date(until).toLocaleTimeString('zh-CN', { hour12: false })}）`);
      scheduleWrite();
    },
    clearOwnerBusy(reason = '') {
      if (state.until === 0) return;
      state = { until: 0, reason: '', setAt: 0 };
      logger?.info?.(`他忙完了：恢复主动（${reason || '他说好了'}）`);
      scheduleWrite();
    },
    remainingMinutes(now = Date.now()) {
      if (state.until <= now) return 0;
      return Math.ceil((state.until - now) / 60_000);
    },
  };
}

/**
 * 从他的话里认出「在忙 / 忙完了」；认不出返回 null（不猜）。
 * 刻意保守：长句不算、句首不是「我」不算，免得把他的抱怨当成「别找我」。
 */
export function detectOwnerBusyCommand(text) {
  const line = String(text).trim();
  if (!line || line.length > 40) return null;

  if (/(?:忙完了?|开完会了|有空了)再(?:聊|说|找你)/.test(line)) return 'busy';
  if (/(?:忙完了|不忙了|开完会了|有空了|可以聊了|我忙好了)/.test(line)) return 'free';
  if (
    /^(?:我)?(?:在忙|忙着|去忙|先忙|得去忙)|^开会|^等下说|^一会儿?再说|^待会儿?说|^晚点说|^忙完(?:了)?再聊/.test(line)
  ) {
    return 'busy';
  }
  return null;
}
