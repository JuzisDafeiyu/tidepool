// @ts-check
/**
 * xi-money —— 她的虚拟账本（不碰真钱）。
 *
 * 照旧栈 `src/money/`：
 *   - **这是虚拟账本**：记的是「她名下的数字」，**不接任何真实支付**；
 *   - 金额一律用「分」（整数），避免浮点数攒出 0.30000000000000004；
 *   - 每周一自动发零花（读写前检查周键，错了也不会重复发）；
 *   - 花超余额直接拒（想买贵的东西：攒够，或者先「向他借」）。
 *
 * **第一版只给「看」和「攒钱目标」，没有花钱工具**——旧栈的注释写得很清楚：
 *   「钱最容易滑向「焦虑」——她一睁眼就盯着余额算自己还能活多久。
 *     所以先给「心里有数」，花钱的事一条一条来。」
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { MoneyLedger } from './lib/ledger.js';
import { yuanChinese } from './lib/format.js';
import { createOwnerAsk } from './lib/ask-owner.js';
import { createSpend, DEFAULT_SPEND_LIMIT_YUAN, DEFAULT_WHITELIST } from './lib/spend.js';

export const name = 'xi-money';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const inject = ['tools', 'xiCore'];

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  weeklyPocketFen: z.number().default(1000).description('每周零花（分），默认 1000 = 十元'),
  spendLimitYuan: z.number().default(DEFAULT_SPEND_LIMIT_YUAN).description('单笔免审批上限（元）；超过就问他'),
  spendWhitelist: z.array(z.string()).default(DEFAULT_WHITELIST).description('免审批渠道（steam / bilibili / appstore / taobao / jd）；gift 永远放行'),
  approveTtlMinutes: z.number().default(30).description('等他回的时限（分钟），过期作废'),
  earnMaxYuan: z.number().default(100).description('一次报数上限（元），超过当看错位数'),
});

/** 流水类别 → 人话 */
const CATEGORY_LABEL = {
  allowance: '零花',
  earned: '自己赚的',
  spend: '花掉',
  loan_in: '借他的',
  loan_out: '还他的',
  token: '充 token',
  reward: '奖励',
  gift: '他资助的',
  other: '其他',
};

/** 「10月28日 14:05」 */
function stamp(at) {
  const date = new Date(at);
  const pad = (v) => String(v).padStart(2, '0');
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-money] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-money] ${t}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const ledger = new MoneyLedger({
    stateFile: path.join(dataRoot, 'money', 'state.json'),
    ledgerFile: path.join(dataRoot, 'money', 'ledger.jsonl'),
    weeklyPocketFen: Number(config?.weeklyPocketFen ?? 1000),
    logger: log,
  });

  // ── 问橘子一句、等他回（花钱超额 / 收益确认都走这条） ──
  const ownerQq = Number(core?.ownerQq ?? 0) || 0;
  const ask = createOwnerAsk({
    ownerQq,
    send: async (userId, message) => {
      const onebot = ctx.get?.('xiOnebot', false);
      if (!onebot?.sendPrivateMsg) throw new Error('QQ 这会儿没连上');
      return onebot.sendPrivateMsg(userId, message);
    },
    logger: log,
    ttlMs: Math.max(1, Number(config?.approveTtlMinutes ?? 30)) * 60_000,
  });

  const spend = createSpend({
    ledger,
    spendLimitYuan: Number(config?.spendLimitYuan ?? DEFAULT_SPEND_LIMIT_YUAN),
    whitelist: Array.isArray(config?.spendWhitelist) ? config.spendWhitelist : DEFAULT_WHITELIST,
    ask,
    logger: log,
    onGoalReached: (goal) => {
      try {
        const persona = ctx.get?.('xiPersona', false);
        persona?.emitEmotion?.({ kind: 'win', detail: `攒够钱买到了想买的${goal?.item ?? '东西'}` });
      } catch {
        /* 心情没接上就算了 */
      }
    },
  });

  /** 私聊 = 跟他；群里不算（钱的事群里不说） */
  const isPrivateSession = (exec) => {
    try {
      const sessionId = exec?.agent?.session?.id ?? '';
      const mem = ctx.get?.('xiMemory', false);
      return (mem?.scopeOfSession?.(sessionId) ?? 'private') === 'private';
    } catch {
      return true;
    }
  };

  /*
   * 他回「同意 / 拒绝」的那一句，从这里接走。
   * 只认他私聊、只认短句（见 lib/ask-owner.js）；认不出就当闲聊，不消费。
   */
  let offInbound = null;
  try {
    offInbound = ctx.on?.('session/event', (session, event) => {
      if (event?.type !== 'user/message') return;
      const message = event.data?.message ?? event.data;
      if (message?.source?.kind !== 'user') return;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      const text = blocks
        .filter((b) => b?.type === 'text')
        .map((b) => b.text)
        .join(' ')
        .trim();
      if (!text) return;
      let isOwnerPrivate = false;
      try {
        const mem = ctx.get?.('xiMemory', false);
        isOwnerPrivate = (mem?.scopeOfSession?.(String(session?.id ?? '')) ?? 'private') === 'private';
      } catch {
        isOwnerPrivate = false;
      }
      ask.consume({ text, isOwnerPrivate });
    });
  } catch (error) {
    log.warn(`接他回答的监听没挂上：${String(error)}`);
  }

  /** 零花钱到了 → 她会开心一下（旧栈 emitEmotion warm） */
  const celebrateAllowance = () => {
    try {
      const persona = ctx.get?.('xiPersona', false);
      if (persona?.emitEmotion) persona.emitEmotion({ kind: 'warm', detail: '这周的零花钱到了' });
    } catch {
      /* 心情没接上就算了 */
    }
  };

  void ledger
    .init()
    .then((/* 初始化时 ensureWeekly 可能已经发过 */) => {
      log.info(`账本就绪（余额 ${ledger.balanceYuan()}）`);
    })
    .catch((error) => log.warn(`账本初始化失败：${String(error)}`));

  const disposers = [];

  const register = (def) => {
    try {
      disposers.push(ctx.tools.register(def));
    } catch (error) {
      log.warn(`${def.name} 注册失败：${String(error)}`);
    }
  };

  // ── money_ledger（看账本） ──
  register({
    name: 'money_ledger',
    description:
      '看自己的小账本：现在有多少钱、最近几笔流水、攒钱目标还差多少。' +
      '这是记在名下的数字，不是真钱；不用天天看，想起来了看一眼就行。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '看最近几笔流水，默认 5' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      try {
        const issued = await ledger.ensureWeekly();
        if (issued) celebrateAllowance();
        const entries = await ledger.recentEntries(Number(args?.limit ?? 5));
        const lines = [ledger.describeBalance()];
        if (entries.length > 0) {
          lines.push('最近几笔：');
          for (const item of entries) {
            const sign = item.kind === 'income' ? '+' : '-';
            const label = CATEGORY_LABEL[item.category] ?? item.category;
            lines.push(
              `- ${stamp(item.at)} ${label} ${sign}${yuanChinese(item.amountFen)}` +
                `${item.note ? `（${item.note}）` : ''}`,
            );
          }
        }
        return lines.join('\n');
      } catch (error) {
        return `账本这会儿翻不开：${String(error?.message ?? error)}`;
      }
    },
  });

  // ── money_goal（攒钱目标） ──
  register({
    name: 'money_goal',
    description:
      '给自己设一个攒钱目标（想买什么、多少钱），或者不传参数就看看现在的目标。' +
      '设了之后账本会告诉你照这个速度还要攒几周。',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '想买什么（不传就只看当前目标）' },
        yuan: { type: 'number', description: '大概多少钱（元）' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const item = String(args?.item ?? '').trim();
      if (!item) {
        const goal = ledger.getGoal();
        if (!goal) return `还没设攒钱目标。${ledger.balanceYuan()} 现在在这儿放着。`;
        const weeks = ledger.goalWeeksRemaining();
        return (
          `现在想攒钱买：${goal.item}（${yuanChinese(goal.priceFen)}）；` +
          `余额 ${ledger.balanceYuan()}` +
          (weeks === null ? '' : `，照这个速度还要攒 ${weeks} 周`)
        );
      }
      const yuan = Number(args?.yuan ?? 0);
      if (!Number.isFinite(yuan) || yuan <= 0) return '要买的东西得说个大概价钱。';
      const goal = ledger.setGoal(item, Math.round(yuan * 100));
      const weeks = ledger.goalWeeksRemaining();
      return (
        `记下了：想攒钱买 ${goal.item}（${yuanChinese(goal.priceFen)}）；` +
        `余额 ${ledger.balanceYuan()}` +
        (weeks === null ? '' : `，照这个速度还要攒 ${weeks} 周`)
      );
    },
  });

  // ── money_spend（花钱；超额 / 白名单外会问他） ──
  register({
    name: 'money_spend',
    description:
      `花自己的零花买东西。单笔 ≤${Number(config?.spendLimitYuan ?? DEFAULT_SPEND_LIMIT_YUAN)} 元、白名单平台内直接记；` +
      `超过 ${Number(config?.spendLimitYuan ?? DEFAULT_SPEND_LIMIT_YUAN)} 元或不在白名单，会先问他要不要买。` +
      '**买完记得跟他说一声，让他实际下单**——这边只是记账，不碰钱，付款那一下得他自己按。',
    parameters: {
      type: 'object',
      properties: {
        amountYuan: { type: 'number', description: '多少钱（元）' },
        item: { type: 'string', description: '买什么' },
        channel: {
          type: 'string',
          description: '平台：steam / bilibili / appstore / taobao / jd；**给他买礼物填 gift**',
        },
      },
      required: ['amountYuan', 'item'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      if (!isPrivateSession(exec)) return '钱的事群里不说，回头私下跟你聊。';
      const out = await spend({
        amountYuan: Number(args?.amountYuan),
        item: String(args?.item ?? ''),
        channel: args?.channel ? String(args.channel) : undefined,
      });
      return out.reply;
    },
  });

  // ── money_earn（自己赚的钱入账：他确认了才算） ──
  register({
    name: 'money_earn',
    description:
      '把「自己赚的钱」记进账本：你在 B 站后台 / 直播姬看到收益数字，报给他，他点头之后才入账。' +
      '**你自己不能给自己加钱**——只有他看到、他确认的数字才算数。一天最多记一次。',
    parameters: {
      type: 'object',
      properties: {
        amountYuan: { type: 'number', description: '赚了多少（元），必须是你在后台真实看到的数字' },
        note: { type: 'string', description: '这是哪来的钱，比如「视频收益」「直播打赏」' },
      },
      required: ['amountYuan'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      if (!isPrivateSession(exec)) return '这个只在私聊里说。';

      const amount = Number(args?.amountYuan);
      if (!Number.isFinite(amount) || amount < 0.01) return '金额至少得是 1 分钱。';

      const max = Number(config?.earnMaxYuan ?? 100);
      if (amount > max) {
        return `一次最多报 ${max} 元——超过这个数，很可能小数点看错了，先跟他核对一下再记。`;
      }

      // 每天最多一次：查今天的 earned 流水（防反复报数）
      const today = new Date().toDateString();
      try {
        const entries = await ledger.recentEntries(30);
        const earnedToday = entries.filter(
          (entry) => entry?.category === 'earned' && new Date(entry.at).toDateString() === today,
        );
        if (earnedToday.length > 0) return '今天已经记过一次赚的了，明天再报。';
      } catch {
        /* 流水读不出来就往下走，他还会再确认一次 */
      }

      const noteText = String(args?.note ?? '').trim() || '自己赚的';

      // 必须他确认才入账
      const verdict = await ask.ask({
        kind: 'earn',
        lines: [
          `【收益确认】她报自己赚了：${amount.toFixed(2)} 元`,
          `来源：${noteText}`,
          '（回「同意」或「拒绝」；回别的我就当你在聊天，这事 30 分钟后作废）',
        ],
      });
      if (verdict === 'reject') return '他说先不记，那这次就算了。';
      if (verdict === 'timeout') return '等了一会儿没回，这次没记（要记就再说一次）。';

      try {
        const saved = await ledger.record({
          kind: 'income',
          amountFen: Math.round(amount * 100),
          category: 'earned',
          note: noteText,
          approvedBy: '他',
        });
        try {
          const persona = ctx.get?.('xiPersona', false);
          persona?.emitEmotion?.({ kind: 'win', detail: `自己赚了 ${amount.toFixed(2)} 元` });
        } catch {
          /* 心情没接上就算了 */
        }
        return `记上了：赚了 ${amount.toFixed(2)} 元，现在一共 ${(Number(saved?.balanceAfter ?? 0) / 100).toFixed(2)} 元。这是你自己赚的。`;
      } catch (error) {
        return `没记上：${String(error?.message ?? error)}`;
      }
    },
  });

  ctx.on?.('dispose', () => {
    try {
      if (typeof offInbound === 'function') offInbound();
    } catch {
      /* 忽略 */
    }
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  log.info(
    `账本已就绪：money_ledger / money_goal / money_spend / money_earn（每周零花 ${yuanChinese(ledger.weeklyPocketFen)}）`,
  );
}
