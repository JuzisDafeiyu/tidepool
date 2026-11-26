// @ts-check
/**
 * xi-onebot —— OneBot v11 正向 WebSocket 接入。
 *
 * 从旧栈 `src/onebot/client.ts` **等价搬迁**（行为不改，只换承载方式）：
 *   - 指数退避重连（3s 起、30s 封顶）
 *   - 接口调用按 echo 匹配 + 30s 超时；连接关闭时让未完成请求立即失败
 *   - meta_event 只记日志不下发；self_id 从事件里记
 *   - 去重：self_id + message_id，10 分钟 TTL（`src/core/dedup.ts` 同规则）
 *
 * 迁移期额外加一道闸门（`AGENTS.md` 9.3）：`xiCore.dryRun = true` 时
 *   **所有 send_* 一律不真发**，把「本来要发什么」写进 `data/xi-dryrun/`。
 *
 * 对外：
 *   服务 `ctx.xiOnebot` —— ready / selfId / callApi / sendPrivateMsg / sendGroupMsg / deleteMsg / getGroupMemberInfo / sendGroupPoke
 *   事件 `xi/event`     —— 所有非 meta 事件（原始 payload）
 *   事件 `xi/message`   —— 已去重的消息事件（post_type='message'）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

export const name = 'xi-onebot';

export const inject = ['xiCore'];

/** 默认配置：键名与旧 `.env` 同名，读不到就用旧默认值 */
import z from '@deepseek-ai/schemastery';

/** 配置 schema：dsh UI 插件配置表单 */
export const Config = z.object({
  wsUrl: z.string().default('').description('OneBot 协议端 WebSocket 地址（ws://127.0.0.1:3002）；留空 = 不连接'),
  accessToken: z.string().default('').description('协议端 access token'),
});

const HERE = path.dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  wsUrl: process.env.ONEBOT_WS_URL || '',
  accessToken: process.env.ONEBOT_ACCESS_TOKEN || '',
  requestTimeout: Number(process.env.ONEBOT_REQUEST_TIMEOUT || 30_000),
  reconnectInterval: Number(process.env.ONEBOT_RECONNECT_INTERVAL || 3_000),
  maxReconnectInterval: Number(process.env.ONEBOT_MAX_RECONNECT_INTERVAL || 30_000),
  /** 去重窗口（毫秒），与旧栈一致 */
  dedupTtlMs: 10 * 60_000,
};

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  /*
   * UI 留空就回退旧 .env（AGENTS 1.3 迁移期口径：键名同名、读不到就回退旧键）。
   * 不补这一句的话，schema 的 `default('')` 会把 DEFAULTS 里读到的 ONEBOT_WS_URL 冲成空，
   * 表现就是「.env 里明明配了，日志说未配置」。
   */
  cfg.wsUrl = String(config?.wsUrl ?? '').trim() || DEFAULTS.wsUrl;
  cfg.accessToken = String(config?.accessToken ?? '').trim() || DEFAULTS.accessToken;
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-onebot] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-onebot] ${t}`),
    error: (t) => ctx.logger?.error?.(`[xi-onebot] ${t}`),
    debug: () => {},
  };
  const dryRun = core?.dryRun !== false;

  /** 失败上报（xi-observe 没装就静默）：留痕 + 让她决定要不要主动说一句 */
  const reportFailure = (event, message, error) => {
    try {
      ctx.get?.('xiObserve', false)?.reportError?.({
        level: 'error',
        component: 'onebot',
        event,
        message,
        error,
      });
    } catch {
      /* 上报失败不影响主流程 */
    }
  };

  // ── 去重（src/core/dedup.ts 同规则） ────────────────────────────────
  const seen = new Map();
  const firstSeen = (selfId, messageId) => {
    const key = `${selfId}:${messageId}`;
    const now = Date.now();
    const at = seen.get(key);
    if (at !== undefined && now - at < cfg.dedupTtlMs) return false;
    seen.set(key, now);
    if (seen.size >= 5_000) {
      for (const [k, t] of seen) if (now - t >= cfg.dedupTtlMs) seen.delete(k);
    }
    return true;
  };

  // ── 连接状态 ────────────────────────────────────────────────────────
  /** @type {import('ws').WebSocket | null} */
  let ws = null;
  const pending = new Map();
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let closedByUser = false;
  let selfId = null;

  const ready = () => ws?.readyState === WebSocket.OPEN;

  const rejectAllPending = (error) => {
    for (const [echo, item] of pending) {
      clearTimeout(item.timer);
      item.reject(error);
      pending.delete(echo);
    }
  };

  // ── 干跑：不发，只落盘 ──────────────────────────────────────────────
  const recordDryRun = (action, params) => {
    try {
      const dir = core?.paths?.dryRunDir ?? path.resolve(path.resolve(HERE, '../..'), 'data/xi-dryrun');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const file = path.join(dir, `${stamp}-${action}-${randomUUID().slice(0, 8)}.json`);
      fs.writeFileSync(
        file,
        JSON.stringify({ at: new Date().toISOString(), action, params, note: 'dry-run：未发送' }, null, 2),
        'utf8',
      );
      log.info(`[dry-run] ${action} 未发送，已落盘 ${path.basename(file)}`);
    } catch (error) {
      log.warn(`[dry-run] 落盘失败：${String(error)}`);
    }
  };

  // ── 接口调用 ────────────────────────────────────────────────────────
  async function callApi(action, params = {}) {
    if (dryRun && action.startsWith('send_')) {
      recordDryRun(action, params);
      return { status: 'ok', retcode: 0, data: { message_id: 0, dryRun: true }, echo: 'dry-run' };
    }
    if (!ready() || !ws) throw new Error('OneBot 尚未连接，无法调用接口');

    const echo = randomUUID();
    const socket = ws;
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(echo);
        reject(new Error(`调用接口 ${action} 超时（${cfg.requestTimeout} ms）`));
      }, cfg.requestTimeout);
      pending.set(echo, { resolve, reject, timer });
      socket.send(JSON.stringify({ action, params, echo }), (error) => {
        if (!error) return;
        clearTimeout(timer);
        pending.delete(echo);
        reject(error);
      });
    });

    if (response.retcode !== 0) {
      const detail = response.message || response.wording || '未知错误';
      log.warn(`${action} 返回错误 retcode=${response.retcode} ${detail}`);
      throw new Error(`接口 ${action} 返回错误：retcode=${response.retcode} ${detail}`);
    }
    return response;
  }

  // ── 收数据 ──────────────────────────────────────────────────────────
  function onMessage(data) {
    let payload;
    try {
      payload = JSON.parse(data.toString());
    } catch {
      log.warn('收到无法解析的 OneBot 数据，已忽略');
      return;
    }

    if (payload.self_id) selfId = Number(payload.self_id);

    if (payload.echo !== undefined) {
      const item = pending.get(payload.echo);
      if (item) {
        clearTimeout(item.timer);
        pending.delete(payload.echo);
        item.resolve({
          status: payload.status ?? 'ok',
          retcode: payload.retcode ?? 0,
          data: payload.data,
          echo: payload.echo,
          message: payload.message,
          wording: payload.wording,
        });
        return;
      }
    }

    if (payload.post_type === 'meta_event') {
      if (payload.meta_event_type === 'lifecycle') {
        log.info(`机器人 ${selfId ?? '未知'} 已上线（${payload.sub_type ?? ''}）`);
      }
      return;
    }

    ctx.emit?.('xi/event', payload);

    if (payload.post_type === 'message') {
      // 自己发的消息（有些协议端会上报）不能当成「他说话」，否则她会自问自答
      const author = Number(payload.user_id ?? 0);
      const self = Number(payload.self_id ?? selfId ?? 0);
      if (author > 0 && self > 0 && author === self) {
        log.debug(`自己的消息已忽略 message_id=${payload.message_id}`);
        return;
      }

      const id = payload.message_id;
      if (id !== undefined && !firstSeen(Number(payload.self_id ?? selfId ?? 0), Number(id))) {
        log.debug(`重复消息已忽略 message_id=${id}`);
        return;
      }
      const where = payload.message_type === 'group' ? `群 ${payload.group_id}` : `私聊 ${payload.user_id}`;
      log.info(`收到${where}消息 message_id=${id}`);
      ctx.emit?.('xi/message', payload);
    }
  }

  // ── 连接与重连 ──────────────────────────────────────────────────────
  function scheduleReconnect() {
    if (closedByUser || reconnectTimer) return;
    const delay = Math.min(cfg.reconnectInterval * 2 ** reconnectAttempts, cfg.maxReconnectInterval);
    reconnectAttempts += 1;
    log.info(`${delay} ms 后重连（第 ${reconnectAttempts} 次）`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, delay);
  }

  function open() {
    if (closedByUser) return;
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;

    const headers = cfg.accessToken ? { Authorization: `Bearer ${cfg.accessToken}` } : undefined;
    log.info(`正在连接 OneBot：${cfg.wsUrl}`);

    const socket = new WebSocket(cfg.wsUrl, { headers });
    ws = socket;

    socket.on('open', () => {
      reconnectAttempts = 0;
      log.info('OneBot 连接成功');
      ctx.emit?.('xi/connected');
    });
    socket.on('message', onMessage);
    socket.on('error', (error) => {
      log.warn(`OneBot 连接异常：${error.message}`);
      reportFailure('ws_error', String(error?.message ?? error), error);
    });
    socket.on('unexpected-response', (_req, response) => {
      const message = `OneBot 握手失败：HTTP ${response.statusCode}，检查端口与 ONEBOT_ACCESS_TOKEN`;
      log.error(message);
      reportFailure('handshake_failed', message);
      socket.terminate();
    });
    socket.on('close', (code, reason) => {
      log.warn(`OneBot 连接关闭：code=${code} ${reason?.toString?.() ?? ''}`);
      rejectAllPending(new Error('OneBot 连接已关闭'));
      if (ws === socket) ws = null;
      scheduleReconnect();
    });
  }

  /*
   * 私聊发送口带一层语音：文本里出现 `[语音]` 就先合成一条 record 发出去，成功就不再发文字。
   *
   * 为什么要在这儿做（20261126）：原来这段逻辑在 `xi-dialog` 的「QQ 消息进来 → 回复」路径上，
   * 而她在 dsh 会话里说的话走的是这条直发通道，根本不经过 xi-dialog——那次加 `[语音]`
   * 标记被当普通文字吞了（xi-dialog 的诊断口 wanted/ready 一次都没打）。
   * 发送口是所有路径的必经之地，放这儿不会漏。
   *
   * 失败一律退回纯文字，不沉默：念不出来（太长 / 带代码）发文字并记一条日志，
   * 合成坏了也发文字。xi-dialog 那条老路径先剥过标记的话，这里的判断不会触发（不重复）。
   */
  const sendPrivateWithVoice = async (userId, message) => {
    const parts = Array.isArray(message) ? message : [{ type: 'text', data: { text: String(message ?? '') } }];
    const allText = parts
      .filter((s) => s?.type === 'text')
      .map((s) => String(s?.data?.text ?? ''))
      .join('');
    if (!allText.includes('[语音]')) return callApi('send_private_msg', { user_id: userId, message: parts });

    const spoken = allText.replace(/\[语音\]/g, '').trim();
    const plain = () => callApi('send_private_msg', { user_id: userId, message: [{ type: 'text', data: { text: spoken || allText } }] });
    if (!spoken) return plain();

    try {
      const voice = ctx.get?.('xiVoice', false) ?? null;
      const check = voice?.inspect?.(spoken);
      if (!check?.speakable) {
        log.info(`[语音] 标记但念不出来，这条打字发：${String(check?.detail ?? '没有语音服务')}`);
        return plain();
      }
      const clip = await voice.tts.synthesize(check.spoken);
      await callApi('send_private_msg', {
        user_id: userId,
        message: [{ type: 'record', data: { file: `base64://${clip.audio.toString('base64')}` } }],
      });
      log.info(`已发语音：${check.spoken.length} 字 / ${clip.format} / private`);
      try {
        ctx.get?.('xiLive2d', false)?.speak?.(check.spoken);
      } catch {
        /* 桌宠动不了嘴不影响已经发出去的语音 */
      }
      return null;
    } catch (error) {
      log.warn(`语音没生成出来，改打字：${error instanceof Error ? error.message : String(error)}`);
      return plain();
    }
  };

  // ── 服务 ────────────────────────────────────────────────────────────
  const service = {
    get ready() {
      return ready();
    },
    get selfId() {
      return selfId;
    },
    callApi,
    sendPrivateMsg: (userId, message) => sendPrivateWithVoice(userId, message),
    sendGroupMsg: (groupId, message) => callApi('send_group_msg', { group_id: groupId, message }),
    deleteMsg: (messageId) => callApi('delete_msg', { message_id: messageId }),
    getGroupMemberInfo: (groupId, userId) =>
      callApi('get_group_member_info', { group_id: groupId, user_id: userId, no_cache: false }),
    sendGroupPoke: (groupId, userId) => callApi('group_poke', { group_id: groupId, user_id: userId }),
    /** 接线状态（给 xi-dialog / 自检用） */
    status: () => ({ connected: ready(), url: cfg.wsUrl, selfId, dryRun }),
  };

  let disposeService = null;
  try {
    disposeService = ctx.provide('xiOnebot', service);
  } catch (error) {
    log.error(`provide('xiOnebot') 失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    closedByUser = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    rejectAllPending(new Error('客户端已关闭'));
    try {
      ws?.close();
    } catch {
      /* 忽略 */
    }
    ws = null;
    try {
      if (typeof disposeService === 'function') disposeService();
    } catch {
      /* 忽略 */
    }
  });

  // ── 启动 ────────────────────────────────────────────────────────────
  if (!cfg.wsUrl) {
    log.warn('未配置 wsUrl（ONEBOT_WS_URL）→ 接入层未启用，不会连接任何协议端');
  } else {
    open();
  }

  log.info(`xi-onebot 已加载 dryRun=${dryRun} wsUrl=${cfg.wsUrl || '(空)'}`);
}
