// @ts-check
/**
 * xi-cost —— token 计量（她/你知道花了多少钱）。
 *
 * 三条红线（旧栈 src/cost/meter.ts 原文，一条不改）：
 *   - **不做降级阶梯**：只有记账，没有任何「预算剩余」驱动的行为开关；
 *   - **不改她的行为**：计量失败也只是少一行日志，绝不影响对话；
 *   - **不把计费状态喂给模型**：产物只给日志和 `cost_*` 工具看（不注入上下文）。
 *
 * 数据源：dsh 的 session 投影缓存（`~/.dsh/storages/session_projcache/sessions/*.json`）。
 * 它是累积值，所以按会话做增量；读不到就静默跳过。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { CostMeter } from './lib/cost.js';
import { createBudget } from './lib/budget.js';

export const name = 'xi-cost';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const inject = ['tools', 'xiCore'];

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('自动采集总开关'),
  intervalMinutes: z.number().default(10).description('多久扫一次 dsh 的用量缓存'),
});

export function apply(ctx, config) {
  const enabled = config?.enabled !== false;
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-cost] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-cost] ${t}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const meter = new CostMeter({
    usageFile: path.join(dataRoot, 'cost', 'usage.jsonl'),
    snapshotFile: path.join(dataRoot, 'cost', 'snapshot.json'),
    logger: log,
  });

  /* 每日预算：界面里设（左侧栏「预算」），这里只管存取 + 今天超没超 */
  const budget = createBudget({ file: path.join(dataRoot, 'cost', 'budget.json'), logger: log });

  let timer = null;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const entries = await meter.collect();
      if (entries.length) {
        const yuan = entries.reduce((s, e) => s + (e.yuan ?? 0), 0);
        log.debug?.(`用量 +${entries.length} 笔（约 ${yuan.toFixed(3)} 元）`);
      }
    } catch (error) {
      log.warn(`用量采集失败：${String(error)}`);
    } finally {
      running = false;
    }
  };

  void meter
    .init()
    .then(() => {
      if (!enabled) {
        log.info('自动采集已关闭（手动仍可用 cost_now）');
        return;
      }
      const minutes = Math.max(1, Number(config?.intervalMinutes ?? 10));
      timer = setInterval(() => void tick(), minutes * 60_000);
      timer.unref?.();
      setTimeout(() => void tick(), 20_000).unref?.();
      log.info(`用量采集已启用（每 ${minutes} 分钟扫一次 dsh 投影缓存）`);
    })
    .catch((error) => log.warn(`用量计量初始化失败：${String(error)}`));

  const disposers = [];
  const register = (def) => {
    try {
      disposers.push(ctx.tools.register(def));
    } catch (error) {
      log.warn(`${def.name} 注册失败：${String(error)}`);
    }
  };

  // ── cost_today（今天花了多少） ──
  register({
    name: 'cost_today',
    description:
      '看今天花了多少 token / 约多少钱（按 deepseek-flash 单价估算）。' +
      '想知道就说一声，不用天天看——这只是个数字，不是你的任务。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      await tick();
      return meter.describe(1);
    },
  });

  // ── cost_summary（最近几天） ──
  register({
    name: 'cost_summary',
    description: '看最近几天的用量走势（默认 7 天）。',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '看最近几天，默认 7' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      await tick();
      return meter.describe(Math.max(1, Number(args?.days ?? 7)));
    },
  });

  // ── cost_now（手动采一次，不报告） ──
  register({
    name: 'cost_now',
    description: '立刻采一次用量（平时会自动采，不用手动点）。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      const entries = await meter.collect();
      const yuan = entries.reduce((s, e) => s + (e.yuan ?? 0), 0);
      return entries.length
        ? `采到 ${entries.length} 笔新用量，约 ${yuan.toFixed(3)} 元。`
        : '没有新用量（可能这会儿没在聊）。';
    },
  });

  // 暴露给周报 / 其他模块
  try {
    ctx.provide?.('xiCost', { meter, budget, summary: (days) => meter.summary(days) });
  } catch (error) {
    log.warn(`xiCost 服务注册失败：${String(error)}`);
  }

  /*
   * `/xi/budget`：界面「预算」页用（读今天用量 / 读写上限）。
   * 路由是**可选**的：拿不到 webServer 就等一下（最多 10 秒），再拿不到只记日志，不影响计量。
   * 撞 duplicate 要重试——改配置会热重载，旧实例的路由还没释放（同 xi-config-ui 的经验）。
   * 20261103 修：以前先试 `ctx.webServer`（没 inject，直接抛）再退回 `ctx.get`，
   * 一抛就被 catch，`ctx.get` 永远没执行过 → 预算页从来没注册过。
   */
  let budgetRouteDispose = null;
  /** 等 webServer 就绪的定时器（插件被 dispose 时要停掉） */
  let routeTimer = null;
  const handler = async (req, res) => {
      const json = (code, body) => {
        res.statusCode = code;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(body));
      };
      try {
        const method = String(req.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          json(200, { ok: true, ...(await budget.today(meter)) });
          return;
        }
        if (method === 'POST') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const raw = Buffer.concat(chunks).toString('utf8');
          const body = raw ? JSON.parse(raw) : {};
          const saved = await budget.set(body?.dailyTokens);
          json(saved.ok ? 200 : 500, { ok: saved.ok, dailyTokens: saved.dailyTokens, ...(await budget.today(meter)) });
          return;
        }
        json(405, { error: '只支持 GET / POST' });
      } catch (error) {
        log.warn(`/xi/budget 处理失败：${String(error)}`);
        json(500, { error: String(error?.message ?? error) });
      }
    };

    /*
     * 拿 webServer → 注册 /xi/budget。
     *
     * 20261103 实测：无头起 xi profile 时 webServer 比本插件晚一步装配，原来「一上来拿不到
     * 就放弃」等于预算页永远不注册（只留一句 WARN）。改成**最多等 10 秒**（每 0.5 秒试一次），
     * 拿到再注册；还是拿不到才放弃——计量不受影响，只是页面读出默认值。
     */
    const registerBudgetRoute = async (tries = 20) => {
      const server = (() => {
        try {
          /*
           * 只走 `ctx.get('webServer', false)`。
           * 别写 `ctx.webServer?.register` 兜底——本插件没有 inject `webServer`，那一句会直接抛
           * `cannot get property "webServer" without inject`，被 catch 吞掉后**永远**返回 null，
           * 于是无论 webServer 在不在，预算页都不注册（20261103 实测：等了 10 秒仍然没有）。
           */
          return ctx.get?.('webServer', false) ?? null;
        } catch {
          return null;
        }
      })();

      if (!server?.register) {
        if (tries > 0) {
          routeTimer = setTimeout(() => {
            void registerBudgetRoute(tries - 1);
          }, 500);
        } else {
          log.warn('等了 10 秒仍没有 webServer，预算页先不注册（/xi/budget）');
        }
        return;
      }

      for (let attempt = 1; attempt <= 5; attempt += 1) {
        try {
          budgetRouteDispose = server.register({ kind: 'exact', path: '/xi/budget', handler });
          log.info('已注册 /xi/budget 预算端点');
          return;
        } catch (error) {
          if (!/duplicate/i.test(String(error))) {
            log.warn(`注册 /xi/budget 失败：${String(error)}`);
            return;
          }
          if (attempt === 5) {
            log.warn('注册 /xi/budget 失败：旧路由一直没释放（重启 dsh 可恢复）');
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
    };
    void registerBudgetRoute();

  ctx.on?.('dispose', () => {
    try {
      if (typeof budgetRouteDispose === 'function') budgetRouteDispose();
    } catch {
      /* 忽略 */
    }
    if (routeTimer) clearTimeout(routeTimer);
    if (timer) clearInterval(timer);
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
  });
}
