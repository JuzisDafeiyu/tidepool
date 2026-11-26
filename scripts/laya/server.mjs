/**
 * Laya 桩服务（**不是真打分**，别当生产用）
 *
 * 两个用途：
 *   1. 让 `src/persona/laya.ts` 能端到端测通（客户端 + 埋点 + 情绪变化）；
 *   2. **当接口约定参考**——你要接真模型时，只换掉 `scoreOf()` 就行。
 *
 * 接口：
 *   POST /score
 *   请求：{"text": "要打分的文本"}
 *   响应：{"score": -3.0 ~ 3.0, "reason": "可选"}
 *
 * 起服务：node scripts/laya/server.mjs
 * 然后 .env 里开：PERSONA_LAYA_ENABLED=true
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.LAYA_PORT ?? 8765);

/** 正面 / 负面词表：**只用来让桩服务有点反应**，不是真语义理解 */
const POSITIVE = ['可爱', '治愈', '开心', '好听', '好吃', '浪漫', '厉害', '温柔', '美好', '喜欢'];
const NEGATIVE = ['难过', '悲伤', '痛苦', '恐怖', '恶心', '糟糕', '遗憾', '孤独', '冷漠', '讨厌'];

/**
 * 桩打分：数正负词。
 *
 * **换成真模型时**：把这里替换成「模型推理 → 输出 -3~+3」，
 * 其余（超时 / 降级 / 埋点）都不用动。
 */
function scoreOf(text) {
  let score = 0;
  for (const word of POSITIVE) if (text.includes(word)) score += 1;
  for (const word of NEGATIVE) if (text.includes(word)) score -= 1;
  return Math.max(-3, Math.min(3, score));
}

const server = createServer((req, res) => {
  if (req.method !== 'POST' || !req.url?.startsWith('/score')) {
    res.writeHead(404).end();
    return;
  }

  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    // 防有人灌大包
    if (body.length > 64 * 1024) req.destroy();
  });

  req.on('end', () => {
    let text = '';
    try {
      text = String(JSON.parse(body)?.text ?? '');
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'body 不是合法 JSON' }));
      return;
    }

    const score = scoreOf(text);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ score, reason: `桩打分（正负词计数）：${score}` }));
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[laya 桩] 已起：http://127.0.0.1:${PORT}/score`);
  console.log('[laya 桩] 注意：这是规则打分，不是真模型；接真模型只需替换 scoreOf()');
});
