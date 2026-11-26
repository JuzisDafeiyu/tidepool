// @ts-check
/**
 * 每日 token 预算（系统侧保险，**不是给她的 KPI**）
 *
 * 用户 20261103 定：放在左侧栏「汐设置」后面（新入口「预算」）。
 * 它只做两件事：
 *   1. 记着「今天用了多少 / 上限多少」；
 *   2. 给出「超没超」这个事实，**不驱动任何行为开关**（xi-cost 的红线：不做降级阶梯）。
 * 她的独处要不要因此少玩，是**看代码的地方自己决定**（目前设计是：不约束她，只防账单）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * @param {{file: string, logger: any}} opts
 */
export function createBudget(opts) {
  const { file, logger } = opts;
  /** @type {{dailyTokens: number}} */
  let state = { dailyTokens: 0 };
  let loaded = false;

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      const limit = Number(parsed?.dailyTokens);
      if (Number.isFinite(limit) && limit >= 0) state.dailyTokens = Math.round(limit);
    } catch (error) {
      // 文件不存在是常态（第一次用），别当错误
      if (error?.code !== 'ENOENT') logger?.warn?.(`预算文件读不出来（按不限处理）：${String(error)}`);
    }
  }

  async function save() {
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(state, null, 2), 'utf8');
      return true;
    } catch (error) {
      logger?.warn?.(`预算保存失败：${String(error)}`);
      return false;
    }
  }

  return {
    /** 读当前设置 */
    async get() {
      await load();
      return { ...state };
    },

    /** 设上限（0 = 不限） */
    async set(dailyTokens) {
      await load();
      const value = Math.max(0, Math.round(Number(dailyTokens) || 0));
      state = { ...state, dailyTokens: value };
      const saved = await save();
      return { ok: saved, ...state };
    },

    /**
     * 今天用了多少、超没超。
     * @param {{summary: (days:number)=>Promise<any>}} meter
     */
    async today(meter) {
      await load();
      let tokens = 0;
      let yuan = 0;
      try {
        const sum = await meter.summary(1);
        const day = sum?.byDay?.[sum.byDay.length - 1];
        tokens = Number(day?.tokens ?? 0);
        yuan = Number(day?.yuan ?? 0);
      } catch (error) {
        logger?.warn?.(`取今日用量失败：${String(error)}`);
      }
      const limit = state.dailyTokens;
      return {
        dailyTokens: limit,
        usedTokens: tokens,
        usedYuan: Number(yuan.toFixed(3)),
        exceeded: limit > 0 && tokens >= limit,
        remaining: limit > 0 ? Math.max(0, limit - tokens) : null,
      };
    },
  };
}