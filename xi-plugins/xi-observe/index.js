// @ts-check
/**
 * xi-observe —— 全局错误记录（照旧栈 src/errors/reporter.ts 的骨架）
 *
 * 目标：任何失败都要留痕，且这个模块自己绝不能把主流程搞挂。
 *   - 落 `data/errors/error-YYYY-MM-DD.jsonl`（按月分片，一行一条，grep 能搜）；
 *   - 同一错误每分钟最多 N 条（RATE_LIMIT_PER_MINUTE，默认 5），其余只累加 count；
 *   - 写入异步化，调用方从不 await。
 *
 * 旁听者：留痕之外还想「说一句」的模块（比如她主动来报失败），
 * 通过 `xi/error` 事件接走。约定：旁听者绝不能抛、绝不能等。
 *
 * 脱敏：密钥、token、cookie、QQ 号、手机号，进盘之前一律处理。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import z from '@deepseek-ai/schemastery';

export const name = 'xi-observe';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  rateLimitPerMinute: z.number().default(5).description('同一条错误每分钟最多落几条完整记录'),
});

export const inject = ['tools', 'xiCore'];

/** 同一条错误每分钟最多落几条完整记录，其余只累加 count */
const RATE_LIMIT_PER_MINUTE = 5;

/** 按「事件指纹」限流的桶 */
function fingerprintOf(component, event) {
  return createHash('sha1').update(`${component}\u0000${event}`).digest('hex').slice(0, 16);
}

/**
 * 查账用：文件现在多大（不存在算 0）。
 *
 * 用「字节数差」而不是「读末尾比对」：错误 / 事件来自多个组件、写队列各自排队，
 * 读完尾巴那一刻别人正好追加，就会被误判成没写进去。追加只发生在末尾，
 * `写完 - 写前 == 这行字节数` 已经足够证明它进去了。
 * 只证明「进了文件」，**不证明已刷盘**。
 *
 * @param {string} file
 * @returns {Promise<number>}
 */
async function statSizeOf(file) {
  try {
    return (await fs.stat(file)).size;
  } catch {
    return 0;
  }
}

/** 脱敏：密钥、token、cookie、URL 参数值、QQ/手机号 */
export function sanitizeText(text) {
  return String(text ?? '')
    .replace(/(sk-[A-Za-z0-9_-]{4})[A-Za-z0-9_-]+/g, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1<redacted>')
    .replace(/((?:token|api[_-]?key|password|secret)=)[^&\s]+/gi, '$1<redacted>')
    .replace(/((?:cookie|set-cookie)\s*:\s*)[^\n]+/gi, '$1<redacted>')
    .replace(/([?&][^=\s]+=)[^&\s]+/g, '$1<redacted>')
    .replace(/(\bQQ\s*[:：]?\s*)(\d{5,11})/gi, (_all, prefix, digits) => `${prefix}***${String(digits).slice(-4)}`)
    .replace(/\b1[3-9]\d{9}\b/g, (digits) => `***${String(digits).slice(-4)}`);
}

function sanitizeContext(context) {
  const masked = {};
  const sensitive = /(qq|userid|groupid|ownerid|phone|token|key|cookie|secret)/i;
  for (const [key, value] of Object.entries(context ?? {})) {
    if (typeof value === 'string' && sensitive.test(key)) {
      masked[key] = value.replace(/\d{5,}/g, (digits) => `***${String(digits).slice(-4)}`);
    } else if (typeof value === 'string') {
      masked[key] = sanitizeText(value).slice(0, 200);
    } else {
      masked[key] = value;
    }
  }
  return masked;
}

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-observe] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-observe] ${t}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const dir = path.join(dataRoot, 'errors');
  /*
   * 事件流水目录：与 `errors/` 分开——错误面板只读 errors，
   * 混在一起会把她「做过什么」和「哪里坏了」搅成一锅。
   */
  const eventDir = path.join(dataRoot, 'events');
  const rateLimit = Number(config?.rateLimitPerMinute ?? RATE_LIMIT_PER_MINUTE);

  /** 最近一分钟的指纹计数（内存，进程重启归零，无所谓） */
  const buckets = new Map(); // fingerprint -> { minute, count }

  /*
   * 写队列：`fs.appendFile` 并发调用**不保证落盘顺序**（实测 count 会写成 1,2,3,5,4）。
   * 流水的价值就在「按时间看」，所以这里串行化——前一条写完才写后一条。
   */
  let writeChain = Promise.resolve();

  /** 上报一条错误；绝不抛、绝不让调用方卡住 */
  function reportError(input) {
    const component = String(input?.component ?? 'unknown');
    const event = String(input?.event ?? 'error');
    const level = input?.level === 'warn' || input?.level === 'fatal' ? input.level : 'error';
    const message = sanitizeText(input?.message ?? '');
    const fingerprint = fingerprintOf(component, event);

    // 限流：同指纹同分钟，超过 N 条只累加 count
    const minute = Math.floor(Date.now() / 60_000);
    const bucket = buckets.get(fingerprint);
    let count = 1;
    if (bucket && bucket.minute === minute) {
      bucket.count += 1;
      count = bucket.count;
    } else {
      buckets.set(fingerprint, { minute, count: 1 });
    }
    const throttled = count > rateLimit;

    // 旁听者（她主动报失败）：同步、绝不 await、绝不抛
    try {
      ctx.emit?.('xi/error', {
        level,
        component,
        event,
        message,
        count,
        throttled,
      });
    } catch {
      /* 旁听者出问题不能影响上报 */
    }

    // 限流后：超出的只记 count，不再写完整记录
    if (throttled) return;

    const doc = {
      ts: new Date().toISOString(),
      level,
      component,
      event,
      message,
      errorName: input?.error?.name,
      errorCode: input?.error?.code,
      stack: input?.error?.stack ? sanitizeText(String(input.error.stack).slice(0, 800)) : undefined,
      context: sanitizeContext(input?.context),
      fingerprint,
      count,
    };

    writeChain = writeChain.then(async () => {
      try {
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, `error-${doc.ts.slice(0, 7)}.jsonl`);
        const line = `${JSON.stringify(doc)}\n`;
        const expected = Buffer.byteLength(line, 'utf8');
        const before = await statSizeOf(file);
        await fs.appendFile(file, line, 'utf8');
        if ((await statSizeOf(file)) - before !== expected) {
          log.warn(`错误落盘对不上：期望 +${expected} 字节 —— ${file}`);
        }
      } catch (error) {
        log.warn(`错误落盘失败：${String(error)}`);
      }
    });
  }

  /**
   * 记一条**事件**（她做了什么），不是故障。
   *
   * 与 `reportError` 同一条写队列（保证时间顺序），但落 `data/events/event-YYYY-MM.jsonl`，
   * 不做限流——动作流水本来就是客观发生的事，压缩掉就查不着了。
   * 绝不抛、绝不 await，调用方只管报。
   */
  function reportEvent(input) {
    const component = String(input?.component ?? 'unknown');
    const event = String(input?.event ?? 'action');
    const doc = {
      ts: new Date().toISOString(),
      component,
      event,
      detail: sanitizeContext(input?.detail),
    };

    writeChain = writeChain.then(async () => {
      try {
        await fs.mkdir(eventDir, { recursive: true });
        const file = path.join(eventDir, `event-${doc.ts.slice(0, 7)}.jsonl`);
        const line = `${JSON.stringify(doc)}\n`;
        const expected = Buffer.byteLength(line, 'utf8');
        const before = await statSizeOf(file);
        await fs.appendFile(file, line, 'utf8');
        if ((await statSizeOf(file)) - before !== expected) {
          log.warn(`事件落盘对不上：期望 +${expected} 字节 —— ${file}`);
        }
      } catch (error) {
        log.warn(`事件落盘失败：${String(error)}`);
      }
    });
  }

  /** 提供查询入口（给后续的「看错误」工具/周报用） */
  const service = {
    reportError,
    reportEvent,
    dir,
    eventDir,
  };

  try {
    ctx.provide?.('xiObserve', service);
  } catch (error) {
    log.warn(`xiObserve 服务注册失败：${String(error)}`);
  }

  log.info(`错误上报已就绪（${dir}）`);

  /*
   * ── exec_log_recent（她把流水写下来了，得能翻回来） ──
   *
   * 旧栈是 `src/logs/tools.ts` 的 `exec_log_recent`，查 Mongo `exec_logs`。
   * 新栈不另起一套记录层（`xi-phone` 里写明了「统一走观察域」），所以这里直接读
   * `data/events/event-YYYY-MM.jsonl`——那是 `reportEvent` 落的地方，也是「她做过什么」的唯一出处。
   *
   * 只给私聊：流水里带会话上下文，群里不看。
   */
  ctx.tools?.register?.({
    name: 'exec_log_recent',
    description:
      '翻最近的执行流水：她做过哪些动作、哪一步失败了。按分类（pc / phone / image / video / skill / system）或关键词筛，只给最近一段时间，别一次翻太多。',
    parameters: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description: '只看哪一类：pc（电脑）/ phone（手机）/ image（画图）/ video（视频）/ skill / system；不填就是全部',
        },
        hours: { type: 'number', description: '往回翻多少小时（默认 24，最多 168）' },
        keyword: { type: 'string', description: '只留包含这个词的（动作名或细节里）' },
        limit: { type: 'number', description: '最多几条（默认 10，最多 30）' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(/** @type {any} */ args, /** @type {any} */ exec) {
      try {
        const sessionId = String(exec?.agent?.session?.id ?? '');
        const scope = ctx.get?.('xiMemory', false)?.scopeOfSession?.(sessionId) ?? 'private';
        if (scope !== 'private') return '群里的不翻流水（里面带会话上下文）。';

        const hours = Math.max(1, Math.min(168, Number(args?.hours) || 24));
        const limit = Math.max(1, Math.min(30, Number(args?.limit) || 10));
        const category = String(args?.category ?? '').trim().toLowerCase();
        const keyword = String(args?.keyword ?? '').trim();
        const since = Date.now() - hours * 3_600_000;

        const rows = await readEventRows(eventDir, since);

        const filtered = rows.filter((row) => {
          if (category && !String(row.component ?? '').toLowerCase().includes(category)) return false;
          if (keyword && !JSON.stringify(row).includes(keyword)) return false;
          return true;
        });

        if (filtered.length === 0) {
          const tail = category ? `「${category}」这类` : '';
          return `这 ${hours} 小时里没翻到${tail}流水${keyword ? `（找的是「${keyword}」）` : ''}。`;
        }

        const picked = filtered.slice(-limit).reverse();
        const lines = picked.map((row) => {
          const clock = String(row.ts ?? '').slice(11, 16);
          const day = String(row.ts ?? '').slice(5, 10);
          const detail = row.detail ? ` · ${summarizeDetail(row.detail)}` : '';
          return `${day} ${clock} ${row.component ?? '?'}/${row.event ?? '?'}${detail}`;
        });
        const more = filtered.length > picked.length ? `\n（还有 ${filtered.length - picked.length} 条更早的，要看就把 hours 调大）` : '';
        return `【最近 ${hours} 小时的流水】\n${lines.join('\n')}${more}`;
      } catch (error) {
        return `翻流水没翻成：${String(error instanceof Error ? error.message : error).slice(0, 120)}`;
      }
    },
  });
}

/**
 * 读 `data/events/event-YYYY-MM.jsonl` 里 `since` 之后的条目（按时间升序）。
 * 最多读两个月：跨月的那几天也能翻到。
 * @param {string} eventDir
 * @param {number} since 毫秒时间戳
 */
export async function readEventRows(eventDir, since) {
  /** @type {any[]} */
  const rows = [];
  const thisMonth = new Date();
  const months = [thisMonth, new Date(thisMonth.getFullYear(), thisMonth.getMonth() - 1, 1)];

  for (const date of months) {
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    const file = path.join(eventDir, `event-${key}.jsonl`);
    let raw = '';
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      try {
        const doc = JSON.parse(text);
        const ts = Date.parse(String(doc.ts ?? ''));
        if (Number.isFinite(ts) && ts >= since) rows.push(doc);
      } catch {
        /* 坏行跳过：流水不能因为一行坏了整份读不出来 */
      }
    }
  }

  rows.sort((a, b) => Date.parse(String(a.ts ?? '')) - Date.parse(String(b.ts ?? '')));
  return rows;
}

/** 细节压成一行短的（流水是给人扫的，不是给机器解析的） */
function summarizeDetail(detail) {
  const text = String(JSON.stringify(detail) ?? '')
    .replace(/[{}\[\]"]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}


