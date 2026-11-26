// @ts-check
/**
 * 独处模式（从旧栈 `src/persona/alone.ts` 等价搬）。
 *
 * 三条边界：独处≠失联（他发消息照回）、落库不停（记录照写，只是他不看）、时长有上限。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function createAloneService(file, logger) {
  let state = { until: 0, reason: '', startedAt: 0 };
  let writeTimer = null;

  async function persist() {
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
      await rename(tmp, file);
    } catch (error) {
      logger?.warn?.(`独处状态落盘失败：${error instanceof Error ? error.message : error}`);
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
      const last =
        parsed.last && typeof parsed.last.endedAt === 'number' && typeof parsed.last.startedAt === 'number'
          ? { startedAt: parsed.last.startedAt, endedAt: parsed.last.endedAt, reason: String(parsed.last.reason ?? '') }
          : undefined;
      if (until > Date.now()) {
        state = {
          until,
          reason: String(parsed.reason ?? ''),
          startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
          ...(last ? { last } : {}),
        };
        logger?.info?.(`她还在独处（还剩 ${Math.ceil((until - Date.now()) / 60_000)} 分钟）`);
      } else if (last) {
        state = { until: 0, reason: '', startedAt: 0, last };
      }
    } catch {
      /* 没有文件 / 解析失败：当没在独处 */
    }
  }

  return {
    init,
    isAlone(now = Date.now()) {
      return state.until > now;
    },
    goAlone(minutes, reason = '', maxMinutes = 180) {
      const now = Date.now();
      const cap = Math.max(1, maxMinutes);
      const wanted = Math.max(1, Math.min(Math.round(minutes), cap));
      const until = now + wanted * 60_000;
      if (until <= state.until) return;
      const startedAt = state.until > now && state.startedAt > 0 ? state.startedAt : now;
      state = { ...state, until, reason, startedAt };
      logger?.info?.(`她开始独处：${wanted} 分钟（上限 ${cap}）${reason ? `：${reason}` : ''}`);
      scheduleWrite();
    },
    leaveAlone(reason = '') {
      if (state.until === 0) return;
      const now = Date.now();
      const last = { startedAt: state.startedAt > 0 ? state.startedAt : now, endedAt: now, reason: state.reason };
      state = { until: 0, reason: '', startedAt: 0, last };
      logger?.info?.(`她结束独处${reason ? `：${reason}` : ''}（这轮 ${Math.round((now - last.startedAt) / 60_000)} 分钟）`);
      scheduleWrite();
    },
    takeAloneReport() {
      const last = state.last;
      if (!last) return '';
      state = { ...state, last: undefined };
      scheduleWrite();
      const minutes = Math.max(1, Math.round((last.endedAt - last.startedAt) / 60_000));
      const when = new Date(last.endedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      return (
        `你刚才自己待了 ${minutes} 分钟（到 ${when} 结束）——这段时间的记录他没看。` +
        '想跟他说就挑着说，不想说也不用解释。'
      );
    },
    remainingMinutes(now = Date.now()) {
      if (state.until <= now) return 0;
      return Math.ceil((state.until - now) / 60_000);
    },
    endsAt(now = Date.now()) {
      return state.until > now ? state.until : 0;
    },
    elapsedMinutes(now = Date.now()) {
      if (state.until <= now || state.startedAt === 0) return 0;
      return Math.floor((now - state.startedAt) / 60_000);
    },
  };
}
