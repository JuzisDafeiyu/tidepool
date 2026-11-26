// @ts-check
/**
 * 模型服务限速（20261103 用户定：60 RPM / 1,000,000 TPM，**硬上限不许超**）
 *
 * 落地位置：宿主 `llm/stream` 瀑布（每个流式模型调用都会经过它），由 `xi-core` 装一次，
 * 所有插件共用同一个闸——不是各插件各写一个。
 *
 * 口径（`汐迁移进dsh.md` 5.7）：
 *   1. 超限**排队等**，不丢调用；
 *   2. 等太久（默认 20 秒）才降级：放行并记一条 warn（宁可慢一点，也不能让她的那句话没影）；
 *   3. 计数按**滚动 60 秒窗**；token 用每次调用回来的 usage 实记，拿不到就按估算补；
 *   4. 不做优先级抢配额，先到先得。
 *
 * 另留**安全余量**（默认 10%）：适配器内部重试会让服务端看到比「逻辑调用」更多的请求，
 * 按 54 RPM / 90 万 TPM 执行，硬上限仍然是 60 / 100 万。
 */

export const WINDOW_MS = 60_000;

/**
 * 估算一次请求会花多少 token（宁可高估）。
 * 拿不到真 usage 时按「JSON 字符数 / 3」算：中文一字约 1~2 token，除 3 已偏保守。
 * @param {any} options GenerateOptions 的形状（这里只读 messages/system/tools）
 */
export function estimateTokens(options) {
  try {
    const parts = [];
    if (Array.isArray(options?.messages)) parts.push(JSON.stringify(options.messages));
    if (typeof options?.system === 'string') parts.push(options.system);
    if (Array.isArray(options?.tools)) parts.push(JSON.stringify(options.tools));
    const chars = parts.join('').length;
    return Math.max(1, Math.ceil(chars / 3));
  } catch {
    return 1;
  }
}

/**
 * @param {{
 *   rpm?: number, tpm?: number, maxWaitMs?: number, reserveRatio?: number,
 *   now?: () => number, sleep?: (ms: number) => Promise<void>, logger?: {warn?: (t: string)=>void, debug?: (t: string)=>void}
 * }} [options]
 */
export function createRateLimiter(options = {}) {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const reserve = Math.max(0, Math.min(0.5, Number(options.reserveRatio ?? 0.1)));
  const rpmCeiling = Math.max(1, Number(options.rpm ?? 60));
  const tpmCeiling = Math.max(1, Number(options.tpm ?? 1_000_000));
  const rpm = Math.max(1, Math.floor(rpmCeiling * (1 - reserve)));
  const tpm = Math.max(1, Math.floor(tpmCeiling * (1 - reserve)));
  const maxWaitMs = Math.max(0, Number(options.maxWaitMs ?? 20_000));
  const logger = options.logger ?? {};
  const startedAt = now();

  /** @type {number[]} */ const requests = [];
  /** @type {Array<{at: number, tokens: number}>} */ const tokens = [];

  const prune = (at) => {
    while (requests.length && at - requests[0] >= WINDOW_MS) requests.shift();
    while (tokens.length && at - tokens[0].at >= WINDOW_MS) tokens.shift();
  };
  const tokensInWindow = () => tokens.reduce((sum, item) => sum + item.tokens, 0);

  return {
    /** 上限（对外报硬上限，内部用打折后的） */
    get limits() {
      return { rpmCeiling, tpmCeiling, rpm, tpm, maxWaitMs, reserve };
    },

    /**
     * 等一个位置。返回 `forfeited: true` 表示等太久了、降级放行。
     * @param {number} [estimatedTokens]
     */
    async acquire(estimatedTokens = 1) {
      const started = now();
      let waited = 0;
      for (;;) {
        const at = now();
        prune(at);
        const rpmFull = requests.length >= rpm;
        const tpmFull = tokensInWindow() + Math.max(0, estimatedTokens) > tpm;
        if (!rpmFull && !tpmFull) {
          requests.push(at);
          return { waited, forfeited: false };
        }
        let wait = 50;
        if (rpmFull) wait = Math.max(wait, WINDOW_MS - (at - requests[0]) + 1);
        if (tpmFull && tokens.length) wait = Math.max(wait, WINDOW_MS - (at - tokens[0].at) + 1);
        if (waited + wait > maxWaitMs) {
          logger.warn?.(
            `模型限速：等了 ${Math.round(waited / 1000)} 秒还没位置，先放这一句过去（${requests.length}/${rpm} RPM、` +
              `${Math.round(tokensInWindow() / 1000)}k/${Math.round(tpm / 1000)}k TPM）`,
          );
          requests.push(at);
          return { waited, forfeited: true };
        }
        await sleep(wait);
        waited += wait;
      }
    },

    /** 记一次调用的真实用量（拿不到就记估算） */
    record(usage, estimatedTokens = 0) {
      const input = Number(usage?.inputTokens ?? 0);
      const output = Number(usage?.outputTokens ?? 0);
      const total = Number(usage?.totalTokens ?? 0);
      const real = input + output > 0 ? input + output : total;
      const value = real > 0 ? real : Math.max(1, Number(estimatedTokens) || 1);
      tokens.push({ at: now(), tokens: value });
      if (tokens.length > 10_000) tokens.splice(0, tokens.length - 10_000);
      return value;
    },

    snapshot() {
      const at = now();
      prune(at);
      return {
        rpmCeiling,
        tpmCeiling,
        rpmInWindow: requests.length,
        rpmLimit: rpm,
        tokensInWindow: tokensInWindow(),
        tpmLimit: tpm,
        maxWaitMs,
        reserve,
        startedAt,
      };
    },

    /** 测试/排障用 */
    reset() {
      requests.length = 0;
      tokens.length = 0;
    },
  };
}

/**
 * 把限速包在一次流式调用外面：先等位置，再放行，边流边把 usage 记上。
 *
 * @param {{ limiter: any, logger?: {warn?: (t: string)=>void, debug?: (t: string)=>void} }} deps
 */
export function createStreamGuard({ limiter, logger = {} }) {
  return async function* guard(options, next) {
    const estimated = estimateTokens(options);
    logger.debug?.(`模型限速：一次调用进闸（${options?.provider ?? '?'}/${options?.model ?? '?'}，估算 ${estimated} token）`);
    const gate = await limiter.acquire(estimated);
    if (gate.waited > 0) logger.debug?.(`模型限速：等了 ${Math.round(gate.waited / 1000)} 秒`);
    let recorded = false;
    for await (const chunk of next()) {
      if (chunk && chunk.type === 'usage') {
        limiter.record(chunk.usage, estimated);
        recorded = true;
      }
      yield chunk;
    }
    if (!recorded) limiter.record(undefined, estimated);
  };
}