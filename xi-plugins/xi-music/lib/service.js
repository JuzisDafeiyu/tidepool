// @ts-check
/**
 * 音乐：知道他在听什么、能接一句歌词、能执行一次指令
 * （等价搬自旧栈 `src/music/service.ts`）
 *
 * 三块都走「外部小程序 + JSON」的路子：
 *   - 读取：PowerShell 调 Windows 系统媒体接口（SMTC），不需要登录任何账号
 *   - 歌词：网易云公开搜索/歌词接口，拿不到就降级成「只有歌名」
 *   - 控制：同一套 SMTC，一次调用只做一个动作
 *
 * 任何一步失败都静默降级——不知道就说不知道，不能报错刷屏，更不能编歌词。
 */
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';

/**
 * @typedef {{ playing:boolean, status?:string, title?:string, artist?:string, album?:string, position?:number, duration?:number, app?:string }} NowPlaying
 * @typedef {{ at:number, text:string }} LyricLine
 * @typedef {'play'|'pause'|'playpause'|'next'|'previous'} MusicAction
 */

/**
 * @param {{ scriptDir:string, timeoutMs:number, cacheMs:number, lyricsEnabled:boolean, controlEnabled:boolean, controlLimitPerMinute:number, logger?:any, runScript?: (name:string, args:string[]) => Promise<string|null>, fetchImpl?: typeof fetch }} options
 */
export function createMusicService(options) {
  /** @type {{at:number, value: NowPlaying|null}|null} */
  let cached = null;
  /** @type {Map<string, LyricLine[]>} */
  const lyricCache = new Map();
  /** @type {number[]} */
  const controlWindow = [];
  const log = options.logger ?? { debug: () => {}, warn: () => {}, info: () => {} };

  /** 调子进程，失败返回 null 并只记一条 debug */
  const runScript =
    options.runScript ??
    ((name, args) => {
      const script = join(resolve(options.scriptDir), name);
      return new Promise((resolvePromise) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
          { timeout: options.timeoutMs, windowsHide: true, encoding: 'utf8' },
          (error, stdout) => {
            if (error) {
              log.debug?.(`媒体脚本失败（${name}）：${error.message}`);
              resolvePromise(null);
              return;
            }
            resolvePromise(String(stdout).trim() || null);
          },
        );
      });
    });

  /** 搜歌 → 取歌词 → 解析成带时间点的行；任何一步失败都返回 null */
  async function fetchLyric(title, artist) {
    const doFetch = options.fetchImpl ?? fetch;
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      Referer: 'https://music.163.com/',
    };

    try {
      const keyword = encodeURIComponent(`${title} ${artist}`.trim());
      const searchUrl = `https://music.163.com/api/search/get/web?s=${keyword}&type=1&limit=3`;
      const searchResponse = await doFetch(searchUrl, { headers, signal: timeoutSignal(options.timeoutMs) });
      if (!searchResponse.ok) return null;

      /** @type {any} */
      const searchData = await searchResponse.json();
      const songId = searchData?.result?.songs?.[0]?.id;
      if (!songId) return null;

      const lyricUrl = `https://music.163.com/api/song/lyric?id=${songId}&lv=1&kv=1&tv=-1`;
      const lyricResponse = await doFetch(lyricUrl, { headers, signal: timeoutSignal(options.timeoutMs) });
      if (!lyricResponse.ok) return null;

      /** @type {any} */
      const lyricData = await lyricResponse.json();
      return parseLrc(lyricData?.lrc?.lyric ?? '');
    } catch (error) {
      log.debug?.(`歌词获取失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  return {
    /** 当前在听什么；没有播放器或读取失败都返回 null */
    async current() {
      const now = Date.now();
      if (cached && now - cached.at < options.cacheMs) return cached.value;

      const raw = await runScript('now-playing.ps1', []);
      const value = raw ? parseNowPlaying(raw) : null;
      cached = { at: now, value };
      return value;
    },

    /** 当前那一句歌词（只给一句）；拿不到返回 null，不编 */
    async currentLyric(nowPlaying) {
      if (!options.lyricsEnabled) return null;
      if (!nowPlaying?.title || nowPlaying.position === undefined) return null;

      const key = `${nowPlaying.title}|${nowPlaying.artist ?? ''}`;
      let lines = lyricCache.get(key);
      if (!lines) {
        lines = (await fetchLyric(nowPlaying.title, nowPlaying.artist ?? '')) ?? [];
        lyricCache.set(key, lines);
      }

      if (lines.length === 0) return null;

      const at = nowPlaying.position;
      /** @type {LyricLine|null} */
      let current = null;
      for (const line of lines) {
        if (line.at <= at + 0.3) current = line;
        else break;
      }
      return current?.text ?? null;
    },

    /** 执行一个动作：一次只做一个，60 秒内最多 N 次，防止「一口气切七首」 */
    async control(action) {
      if (!options.controlEnabled) return { ok: false, error: '音乐控制没打开' };

      const now = Date.now();
      while (controlWindow.length > 0 && now - controlWindow[0] > 60_000) controlWindow.shift();
      if (controlWindow.length >= options.controlLimitPerMinute) {
        return { ok: false, error: '一分钟内切太多次了，先听会儿' };
      }
      controlWindow.push(now);

      const raw = await runScript('media-control.ps1', ['-Action', action]);
      if (!raw) return { ok: false, error: '播放器没响应' };

      try {
        const parsed = JSON.parse(raw);
        // 状态变了，缓存立刻作废
        cached = null;
        return { ok: parsed?.ok === true, ...(translateError(parsed?.error) ? { error: translateError(parsed?.error) } : {}) };
      } catch {
        return { ok: false, error: '读不懂播放器返回' };
      }
    },

    /** 给提示词用的一行描述；没在听就返回 null（不主动播报） */
    async describe(withLyric) {
      const current = await this.current();
      if (!current) return null;

      if (!current.title) {
        return current.playing ? '他开着播放器，但没在放具体的歌。' : '他播放器开着，暂停着。';
      }

      const state = current.playing ? '正在听' : '停在';
      const progress =
        current.position !== undefined && current.duration
          ? `，播到 ${formatClock(current.position)}/${formatClock(current.duration)}`
          : '';
      const line = withLyric ? await this.currentLyric(current) : null;

      return (
        `他${state}《${current.title}》${current.artist ? `（${current.artist}）` : ''}${progress}。` +
        (line ? `正在唱：「${line}」` : '')
      );
    },
  };
}

/** 超时信号（老 node 退回 AbortController） */
function timeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  if (typeof AbortController !== 'undefined') {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), timeoutMs);
    return controller.signal;
  }
  return undefined;
}

/** 解析 PowerShell 输出；没有播放器时返回 null */
export function parseNowPlaying(raw) {
  try {
    const parsed = JSON.parse(String(raw ?? ''));
    if (!parsed || parsed.playing === undefined) return null;
    if (!parsed.title && !parsed.playing) {
      // 没有标题又是暂停状态：多半是根本没有会话
      return parsed.status ? parsed : null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** 解析 LRC，丢掉元信息（作词/作曲）和空行，按时间点排序 */
export function parseLrc(text) {
  /** @type {LyricLine[]} */
  const lines = [];

  for (const raw of String(text ?? '').split('\n')) {
    const matched = /^\[(\d{2}):(\d{2})(?:[.:](\d{2,3}))?\]\s*(.*)$/.exec(raw.trim());
    if (!matched) continue;

    const content = matched[4]?.trim();
    if (!content) continue;
    if (/^(作词|作曲|编曲|制作|混音|母带|出品|监制|录音|吉他|贝斯|鼓|和声)\s*[:：]/.test(content)) continue;

    const minutes = Number(matched[1]);
    const seconds = Number(matched[2]);
    const fraction = matched[3] ? Number(matched[3].padEnd(3, '0')) / 1000 : 0;

    lines.push({ at: minutes * 60 + seconds + fraction, text: content });
  }

  return lines.sort((a, b) => a.at - b.at);
}

/** PowerShell 侧只输出 ASCII，中文提示在这边翻 */
export function translateError(error) {
  if (!error) return undefined;
  if (/no active media session/i.test(String(error))) return '现在没有在放歌的东西';
  return String(error);
}

/** 秒 → m:ss */
export function formatClock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}