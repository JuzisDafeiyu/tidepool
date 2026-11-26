/**
 * 冒烟自检：构建之后、重启之前都跑
 *
 * 只回答一个问题：「这套代码能不能起来」。
 * 不启动机器人、不连 OneBot、不连 Mongo，失败就 exit 1 并把原因说清楚。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const passed: string[] = [];
const failed: string[] = [];

function ok(name: string): void {
  passed.push(name);
}

function fail(name: string, reason: unknown): void {
  const detail = reason instanceof Error ? reason.message : String(reason);
  failed.push(`${name}：${detail}`);
}

async function check(name: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  try {
    const result = fn();
    if (result instanceof Promise) await result;
    ok(name);
  } catch (error) {
    fail(name, error);
  }
}

/** 1. 配置能解析 */
await check('配置可解析（src/config.ts）', async () => {
  const { config } = await import('../src/config.js');
  if (!config.onebot?.wsUrl) throw new Error('ONEBOT_WS_URL 没配');
  if (!Array.isArray(config.selfUpdate?.readonlyPaths)) throw new Error('selfUpdate 分块没解析出来');
  if (!config.selfUpdate.restartFlag) throw new Error('restartFlag 为空');
});

/** 2. 关键模块能导入（不触发副作用） */
await check('自更新模块可导入', async () => {
  const mod = await import('../src/selfupdate/index.js');
  if (typeof mod.createSelfUpdateService !== 'function') throw new Error('缺少 createSelfUpdateService');
});

await check('记忆模块可导入', async () => {
  const mod = await import('../src/memory/index.js');
  if (typeof mod.createMemoryStore !== 'function') throw new Error('缺少 createMemoryStore');
});

await check('会话队列统计可用', async () => {
  const mod = await import('../src/core/session-queue.js');
  const stats = mod.getQueueStats();
  if (typeof stats.active !== 'number' || typeof stats.pending !== 'number') {
    throw new Error('getQueueStats 返回结构不对');
  }
});

/** 3. 运行所需文件在位 */
await check('生产入口存在（dist/index.js）', () => {
  const entry = join(root, 'dist', 'index.js');
  if (!existsSync(entry)) throw new Error(`${entry} 不存在，先 npm run build`);
});

await check('.env 存在', () => {
  if (!existsSync(join(root, '.env'))) throw new Error('项目根没有 .env');
});

/** 结果 */
for (const item of passed) console.log(`✓ ${item}`);
for (const item of failed) console.error(`✗ ${item}`);

if (failed.length > 0) {
  console.error(`\n自检未通过：${failed.length} 项失败`);
  process.exit(1);
}

console.log(`\n自检通过：${passed.length} 项`);
