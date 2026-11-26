// @ts-check
/**
 * xi-live2d —— 桌宠（她自己那个透明置顶小窗）的宿主半。
 *
 * 前端不在这里：用仓库的 `electron-live2d/`（whale 分件模型，canvas 2D），它连
 * `ws://127.0.0.1:<port>` 收状态、把「被戳」报回来。这个插件只干三件事：
 *   ① 把她的状态算成一帧推过去（三层：底子 mood / 场景「她在干嘛」/ 短期反应）；
 *   ② 收他的戳，演一下，顺带记一笔（不写 `messages`，不污染摘要）；
 *   ③ 对外给一个 `xiLive2d` 服务，让 `xi-dialog` 说话时能喊一声 `speak()`。
 *
 * **20261105 重做，跟旧栈 `src/live2d/pet-server.ts` 的差别**（理由见 `md/migrate/桌宠/桌宠.md`）：
 *   - 戳她**不再改 mood**：旧做法戳 20 下就 `noteSulk`，她在 QQ 上会真的变冷淡——
 *     玩闹不该变成情绪债。现在只演反应 + 记一条记忆。
 *   - 表情不再「过阈值才切」，而是连续映射 + 场景 + 反应三层叠。
 *   - 心情没开时用**中性**（energy 0.55），不是全 0 面瘫。
 *
 * 默认关（`enabled: false`）：一副透明窗口开着容易让人以为程序在偷看，得有意识地开。
 */
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import z from '@deepseek-ai/schemastery';
import { WebSocketServer } from 'ws';

import { applyReaction, baseFrame, REACTIONS, speakDuration } from './lib/frame.js';
import { PetRecord } from './lib/record.js';

export const name = 'xi-live2d';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  enabled: z.boolean().default(false).description('桌宠总开关（关着不起 ws、不推帧，但服务还在）'),
  port: z.number().default(38091).description('ws 端口（只绑 127.0.0.1）'),
  token: z.string().default('').description('页面鉴权：空 = 只认本机；填了就要 ?token= 对上'),
  pollSeconds: z.number().default(30).description('底子与场景多久刷新一次（秒，最少 5）'),
  scenesEnabled: z.boolean().default(true).description('按她「在干嘛」切换姿态（发呆/写日记/玩手机/睡了）'),
  recordIdleMin: z.number().default(5).description('他戳完静默多少分钟，才收尾写一条记忆'),
  scheme: z.string().default('deepseek').description('她穿哪套配色（deepseek/harness/chatgpt/claude/gemini/qwen/kimi/minimax）'),
  outfit: z.string().default('maid').description('她穿哪套衣服（maid 女仆装 / cape 披风 / crew 工装）'),
});

/** 形象包里有这几套；写错的当没听见，不把页面搞崩 */
const SCHEMES = new Set(['deepseek', 'harness', 'chatgpt', 'claude', 'gemini', 'qwen', 'kimi', 'minimax']);
const OUTFITS = new Set(['maid', 'cape', 'crew']);

/** 反向上报频率护栏：每条连接每秒最多几条（超了直接丢，防止页面刷爆） */
const MAX_INBOUND_PER_SEC = 10;
/** 心跳间隔（页面 45 秒收不到就显示「离线」） */
const PING_MS = 30_000;
/** 白名单 */
const PASSIVE_TYPES = new Set(['drag', 'doubleClick', 'gaze']);
const PARTS = new Set(['head', 'face', 'body', 'drag']);

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-live2d] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-live2d] ${t}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const enabled = config?.enabled === true;
  const port = Math.max(1024, Number(config?.port ?? 38091));
  const token = String(config?.token ?? '').trim();
  const pollMs = Math.max(5, Number(config?.pollSeconds ?? 30)) * 1000;
  const scenesEnabled = config?.scenesEnabled !== false;

  /**
   * 她现在穿什么。
   *
   * 批次 A（20261117）：配色 × 服装的**当前值**放在这里，随每帧推给页面。
   * 「谁来决定」不在这层——`look()` 是给她自己（A2 的换装动作）和橘子（菜单 / 配置）用的，
   * 本插件只负责记住并告诉前端，不排班、不按时间自动换。
   */
  const look = {
    scheme: SCHEMES.has(String(config?.scheme)) ? String(config.scheme) : 'deepseek',
    outfit: OUTFITS.has(String(config?.outfit)) ? String(config.outfit) : 'maid',
  };

  /** 记忆：静默收尾写一条（key 按天，一天一条） */
  const record = new PetRecord({
    saveMemory: (payload) => {
      const mem = ctx.get?.('xiMemory', false);
      if (!mem?.saveMemory) return Promise.reject(new Error('xiMemory 没就绪'));
      return mem.saveMemory(payload);
    },
    logger: log,
    idleMin: Number(config?.recordIdleMin ?? 5),
  });

  /** @type {import('ws').WebSocketServer|null} */
  let wss = null;
  /** @type {http.Server|null} */
  let server = null;
  /** @type {NodeJS.Timeout|null} */
  let frameTimer = null;
  /** @type {NodeJS.Timeout|null} */
  let speakTimer = null;
  let started = false;
  /** 上次推出去的帧（序列化后比对，值没变就不推） */
  let lastFrameJson = '';
  let lastPingAt = 0;

  /** 当前反应（短期盖住底子，到点自己掉） */
  /** @type {{kind: string, until: number}|null} */
  let reaction = null;
  /** 反应到点回落的定时器（不推这一下，页面会停在反应那一帧等轮询） */
  /** @type {NodeJS.Timeout|null} */
  let reactTimer = null;

  /** 场景：读她自己那段时间的状态（`data/self/state.json`），读不到就当发呆 */
  const readScene = async () => {
    if (!scenesEnabled) return 'idle';
    try {
      const raw = await fs.readFile(path.join(dataRoot, 'self', 'state.json'), 'utf8');
      const st = JSON.parse(raw)?.state ?? {};
      if (st.state === 'sleeping') return 'sleeping';
      const what = String(st?.doing?.what ?? st?.doing?.title ?? '');
      if (/写|日记/.test(what)) return 'writing';
      if (/手机/.test(what)) return 'phone';
      if (/玩|游戏/.test(what)) return 'playing';
      return 'idle';
    } catch {
      return 'idle';
    }
  };

  const send = (payload) => {
    if (!wss) return 0;
    const text = JSON.stringify(payload);
    let n = 0;
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(text);
        n += 1;
      }
    }
    return n;
  };

  /** 现在该显示什么样：底子 + 场景 + 反应 */
  const currentFrame = async () => {
    const now = Date.now();
    if (reaction && now >= reaction.until) reaction = null;
    const persona = ctx.get?.('xiPersona', false);
    const mood = persona?.snapshot?.() ?? null;
    const frame = applyReaction(baseFrame({ mood, scene: await readScene() }), reaction, now);
    // 穿什么跟着每帧走：值变了下一帧就换，页面自己比对，不重复载图
    return { ...frame, look: { scheme: look.scheme, outfit: look.outfit } };
  };

  /** 立刻算一帧推过去（值没变就不推） */
  const pushFrame = async () => {
    if (!started) return null;
    const frame = await currentFrame();
    const json = JSON.stringify(frame);
    if (json === lastFrameJson) return frame;
    lastFrameJson = json;
    send(frame);
    return frame;
  };

  /** 演一个反应（视觉，不碰心情） */
  const react = (kind) => {
    const spec = /** @type {any} */ (REACTIONS)[kind];
    if (!spec) return false;
    reaction = { kind, until: Date.now() + spec.ms };
    void pushFrame();
    /*
     * 到点要**主动**推一帧回落。
     * 只靠 30 秒轮询的话，反应演完页面上还停在那个表情/姿态，看着像「点一下卡住了」（20261105 实机）。
     */
    if (reactTimer) clearTimeout(reactTimer);
    reactTimer = setTimeout(() => {
      reaction = null;
      void pushFrame();
    }, spec.ms + 40);
    reactTimer.unref?.();
    return true;
  };

  /**
   * 他说了一句话（她的回复）→ 推「开口」。
   *
   * 只推开始 / 说完，波形由页面自己按字数跑正弦——按帧推口型会把 ws 刷成每秒几十条。
   */
  const speak = (text) => {
    if (!started) return { ok: false, reason: '桌宠没开' };
    const durationMs = speakDuration(text);
    reaction = { kind: 'speak', until: Date.now() + Math.min(durationMs, 1500) };
    void pushFrame();
    // 带一句原文：桌面上的窗口把它冒成气泡（只在这一条上，长句由页面截断）
    send({ type: 'speak', durationMs, text: String(text ?? '').slice(0, 300) });
    if (speakTimer) clearTimeout(speakTimer);
    speakTimer = setTimeout(() => send({ type: 'speak-end' }), durationMs);
    speakTimer.unref?.();
    return { ok: true, durationMs };
  };

  /** 被戳：演一下 + 记一笔（不动心情） */
  const poke = (part) => {
    record.note();
    react(PARTS.has(String(part)) ? String(part) : 'body');
    return record.status();
  };

  /**
   * 「她注意到他在干嘛」（旧栈 `pushAttention` 的位置）。
   *
   * 页面那边 `attention` 只演 1.5 秒就回落、10 分钟后失效，所以这里不用定时器：
   * 谁注意到了就报一次，同一类值不重复推（照旧栈）。
   */
  let lastAttention = null;
  const attention = (value) => {
    if (!started) return false;
    const v = value === 'working' || value === 'watching' ? value : null;
    if (v === lastAttention) return false;
    lastAttention = v;
    send({ type: 'attention', attention: v });
    return true;
  };

  const status = () => ({
    enabled,
    started,
    port,
    clients: wss ? wss.clients.size : 0,
    reaction,
    look: { ...look },
    record: record.status(),
  });

  /**
   * 换一套（她自己换，或者橘子替她挑）。
   *
   * 只改「穿什么」，不碰心情、不记事件——换衣服不是情绪事件，是日常。
   * 写错的名字直接拒（回 `ok:false` 并带上现在穿的），不静默换成别的。
   * @param {{scheme?: string, outfit?: string}} next
   */
  const setLook = (next) => {
    const scheme = String(next?.scheme ?? look.scheme);
    const outfit = String(next?.outfit ?? look.outfit);
    if (!SCHEMES.has(scheme) || !OUTFITS.has(outfit)) {
      return { ok: false, reason: `没有这套：${scheme} / ${outfit}`, look: { ...look } };
    }
    if (scheme === look.scheme && outfit === look.outfit) {
      return { ok: true, unchanged: true, look: { ...look } };
    }
    look.scheme = scheme;
    look.outfit = outfit;
    lastFrameJson = ''; // 强制推一帧：页面立刻换，不等 30 秒轮询
    void pushFrame();
    log.info(`换装：${scheme} × ${outfit}`);
    return { ok: true, look: { ...look } };
  };

  // ── 服务：不管开没开都给，她说不了话时调用方只拿到 ok:false ──
  try {
    ctx.provide?.('xiLive2d', {
      speak,
      attention,
      react,
      poke,
      look: setLook,
      status,
      frameNow: () => (started ? currentFrame() : null),
    });
  } catch (error) {
    log.warn(`provide('xiLive2d') 失败（说话时桌宠不会动嘴）：${String(error)}`);
  }

  if (!enabled) {
    log.info('桌宠关着（enabled=false）；打开后重启 dsh 才会起窗口服务');
    return;
  }

  // ── ws 服务（只绑 127.0.0.1）──
  server = http.createServer((req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('桌宠只走 WebSocket');
  });

  wss = new WebSocketServer({
    server,
    verifyClient: (info) => {
      if (!token) return true; // 只绑 loopback，本机就是自己人
      try {
        const url = new URL(info.req.url ?? '/', 'http://localhost');
        return url.searchParams.get('token') === token;
      } catch {
        return false;
      }
    },
  });

  wss.on('connection', (socket) => {
    log.info('桌宠页面连上了');
    lastFrameJson = '';
    void pushFrame();
    send({ type: 'ping' });

    let windowStart = Date.now();
    let count = 0;

    socket.on('message', (raw) => {
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        count = 0;
      }
      count += 1;
      if (count > MAX_INBOUND_PER_SEC) {
        if (count === MAX_INBOUND_PER_SEC + 1) log.warn('桌宠反向消息太密（每秒超过 10 条），后面的丢掉');
        return;
      }

      /** @type {any} */
      let msg = null;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      const type = String(msg?.type ?? '');

      if (type === 'poke') {
        const part = String(msg?.part ?? '');
        if (PARTS.has(part)) poke(part);
        return;
      }
      /*
       * 窗口右键菜单里换了衣服 / 配色：由**她自己这边**记住再推回去。
       * 窗口那边只负责「替他点一下」，穿什么是这层说了算，免得两边对不上。
       * 名字不合法的 setLook 会回 ok:false 并保持原样。
       */
      if (type === 'look') {
        setLook({ scheme: msg?.scheme, outfit: msg?.outfit });
        return;
      }
      if (PASSIVE_TYPES.has(type)) return; // 白名单内但只演不处理
    });

    socket.on('close', () => log.info('桌宠页面断开了'));
    socket.on('error', (error) => log.warn(`桌宠连接出错：${String(error)}`));
  });

  server.listen(port, '127.0.0.1', () => {
    started = true;
    log.info(`桌宠服务已起：ws://127.0.0.1:${port}${token ? '?token=***' : ''}`);
  });
  server.on('error', (error) => log.warn(`桌宠服务起不来（${port}）：${String(error)}`));

  // ── 帧循环：底子 + 场景（反应由事件即时插队）──
  frameTimer = setInterval(() => {
    void pushFrame();
    const now = Date.now();
    if (now - lastPingAt >= PING_MS) {
      lastPingAt = now;
      send({ type: 'ping' });
    }
  }, pollMs);
  frameTimer.unref?.();

  ctx.on?.('dispose', () => {
    started = false;
    if (frameTimer) clearInterval(frameTimer);
    if (speakTimer) clearTimeout(speakTimer);
    if (reactTimer) clearTimeout(reactTimer);
    frameTimer = null;
    speakTimer = null;
    reactTimer = null;
    record.close();
    try {
      wss?.close();
    } catch {
      /* 忽略 */
    }
    try {
      server?.close();
    } catch {
      /* 忽略 */
    }
    wss = null;
    server = null;
  });

  log.info(`桌宠插件已装：端口 ${port}、轮询 ${pollMs / 1000}s（关掉 enabled 就不起服务）`);
}