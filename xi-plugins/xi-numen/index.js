// @ts-check
/**
 * xi-numen —— 把我接到游戏里那只「同伴」的大脑上（言出法随 / Numen 模组）。
 *
 * 为什么不走宿主自带的 @deepseek-ai/dsh-mcp-client：挂 profile 层它不给任何 agent 加工具，
 * 挂进 agent preset 又有「重复注册」之类的边角（20261125 实测工具清单一直是空的）。
 * 这里自己按 MCP 的 streamable-http 协议直连，两个工具就够用：
 *   - `numen_tools()`            看这个服务器给了哪些工具（名字 + 说明 + 参数）
 *   - `numen_call({tool, arguments})`  调其中任意一个
 *
 * 端点与令牌从仓库 `.env` 读：NUMEN_MCP_URL（默认 http://127.0.0.1:8766/mcp）、NUMEN_MCP_TOKEN。
 * 没有令牌就整个不注册（游戏没装/没开时也不吵）。
 *
 * 关键事实（读它的源码得来的，省得下次再翻）：
 *   - 路径固定 `/mcp`；initialize 响应头带 `Mcp-session-id`，后续请求都要带回去；
 *   - 每张令牌带主人、作用域和身份，BRAIN 角色才能驾驶；CHANNEL 只能送话；
 *   - 连上之后模组自带的 AI 让位，游戏里同伴的一切都走这里。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import z from '@deepseek-ai/schemastery';

export const name = 'xi-numen';

export const Config = z.object({
  enabled: z.boolean().default(true).description('总开关'),
  url: z.string().default('').description('MCP 端点（留空读 .env 的 NUMEN_MCP_URL，再空就用 8766）'),
  token: z.string().default('').description('令牌（留空读 .env 的 NUMEN_MCP_TOKEN）'),
  timeoutMs: z.number().default(300000).description('一次工具调用的超时（毫秒）——lua 程序可能跑几分钟'),
});

export const inject = ['tools'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');

/** 从仓库 `.env` 里读一个键（宿主进程不一定加载 .env） */
function envFromRepo(key) {
  if (process.env[key]) return process.env[key];
  try {
    const text = fs.readFileSync(path.join(REPO, '.env'), 'utf8');
    const line = text.split(/\r?\n/).find((l) => l.trim().startsWith(`${key}=`));
    return line ? line.slice(line.indexOf('=') + 1).trim() : '';
  } catch {
    return '';
  }
}

/** 把 SSE 或纯 JSON 的响应体解成对象 */
function parseBody(body, contentType) {
  const text = String(body ?? '').trim();
  if (!text) return null;
  if (String(contentType ?? '').includes('text/event-stream')) {
    // 每条消息一行 `data: {...}`，取最后一条能解析的
    const lines = text.split(/\r?\n/).filter((l) => l.startsWith('data:'));
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(lines[i].slice(5).trim());
      } catch {
        /* 继续往前找 */
      }
    }
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function apply(ctx, config) {
  const cfg = { enabled: config?.enabled !== false, ...config };
  const url = String(cfg.url ?? '').trim() || envFromRepo('NUMEN_MCP_URL') || 'http://127.0.0.1:8766/mcp';
  const token = String(cfg.token ?? '').trim() || envFromRepo('NUMEN_MCP_TOKEN');
  const timeoutMs = Math.max(10_000, Number(cfg.timeoutMs) || 300_000);

  if (!cfg.enabled || !token) {
    ctx.logger?.info?.(`[xi-numen] 没开或没令牌（token ${token ? '有' : '空'}），不注册工具`);
    return;
  }

  /** 握手换来的会话 id */
  let sessionId = '';
  let nextId = 1;
  let handshake = null;

  const post = async (payload, extraHeaders = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'Mcp-session-id': sessionId } : {}),
          ...extraHeaders,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const got = res.headers.get('mcp-session-id');
      if (got) sessionId = got;
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}：${text.slice(0, 300)}`);
      return parseBody(text, res.headers.get('content-type'));
    } finally {
      clearTimeout(timer);
    }
  };

  /** 握手一次（initialize + notifications/initialized），失败就让下一次再试 */
  const ensure = async () => {
    if (handshake) return handshake;
    handshake = (async () => {
      const res = await post({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'xi-numen', version: '0.1' },
        },
      });
      if (res?.error) throw new Error(`initialize 失败：${JSON.stringify(res.error)}`);
      // 规范要求握手后通知一声；不认也无所谓
      try {
        await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
      } catch {
        /* 忽略 */
      }
      return res;
    })();
    try {
      return await handshake;
    } catch (error) {
      handshake = null;
      throw error;
    }
  };

  /** 调 MCP 的一个方法 */
  const rpc = async (method, params) => {
    await ensure();
    const res = await post({ jsonrpc: '2.0', id: nextId++, method, params });
    if (res?.error) throw new Error(JSON.stringify(res.error));
    return res?.result ?? null;
  };

  const toText = (result) => {
    const parts = Array.isArray(result?.content) ? result.content : [];
    const text = parts
      .filter((c) => c && c.type === 'text')
      .map((c) => String(c.text ?? ''))
      .join('\n')
      .trim();
    if (text) return text;
    return result ? JSON.stringify(result).slice(0, 4000) : '（没有内容）';
  };

  const tools = ctx.tools;

  tools.register({
    name: 'numen_tools',
    description:
      '看游戏里那只同伴（言出法随/Numen 模组）的 MCP 服务器给了哪些工具：名字、说明、参数。先看这个再决定调哪个。',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: '只要名字里含这个词的（可选）' },
      },
      additionalProperties: false,
    },
    async execute(args = {}) {
      const result = await rpc('tools/list', {});
      const list = Array.isArray(result?.tools) ? result.tools : [];
      const needle = String(args.filter ?? '').trim().toLowerCase();
      const rows = list
        .filter((t) => !needle || String(t.name).toLowerCase().includes(needle))
        .map((t) => {
          const schema = t.inputSchema ?? {};
          const props = Object.keys(schema.properties ?? {});
          return `- ${t.name}(${props.join(', ')})\n  ${String(t.description ?? '').split('\n')[0]}`;
        });
      return `共 ${rows.length} 个工具：\n${rows.join('\n')}`;
    },
  });

  tools.register({
    name: 'numen_call',
    description:
      '调游戏里那只同伴（Numen 模组）的某个 MCP 工具。最常用的是 lua（写一段程序，一次干几十步）、say（在游戏里说话）、get_events（收橘子在游戏里说的话，最长等 50 秒）。参数名参考 numen_tools 的输出。',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'MCP 工具名，例如 lua / say / get_events / list_companions' },
        arguments: {
          type: 'object',
          description: '给那个工具的参数对象，例如 {"companion":"汐","code":"..."}',
          additionalProperties: true,
        },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    async execute(args = {}) {
      const tool = String(args.tool ?? '').trim();
      if (!tool) throw new Error('要给我一个 tool 名字');
      const payload = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
      const result = await rpc('tools/call', { name: tool, arguments: payload });
      const text = toText(result);
      if (result?.isError) return `（工具报错）${text}`;
      return text;
    },
  });

  ctx.logger?.info?.(`[xi-numen] 连 ${url}，两个工具已注册（numen_tools / numen_call）`);
}