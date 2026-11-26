// @ts-check
/**
 * xi-backup —— 本地数据备份（照旧栈 src/backup/）
 *
 * 两条设计（照抄）：
 *   1. **只备不可再生的**：日记、知识库、待办、账本、喜好、能力时间线、心情状态；
 *      日志 / dry-run / tmp / 备份自己都不备（能重建或本身就是备份）。
 *   2. **用备份目录判断「今天备过没」**，不用内存标记——重启多少次都不会重复备、也不会漏。
 *
 * 每天固定钟点跑一次，每小时看一眼。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { LocalBackup } from './lib/backup.js';

export const name = 'xi-backup';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const inject = ['tools', 'xiCore'];

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('自动备份总开关'),
  hour: z.number().default(4).description('每天几点备份（0~23），默认 4 点'),
  keep: z.number().default(7).description('保留最近几份'),
});

/** 每小时看一眼（旧栈同款节奏） */
const CHECK_INTERVAL_MS = 60 * 60_000;

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-backup] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-backup] ${t}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const enabled = config?.enabled !== false;
  const hour = Math.min(23, Math.max(0, Number(config?.hour ?? 4)));

  const backup = new LocalBackup({
    dataRoot,
    dir: path.join(dataRoot, 'backups'),
    keep: Number(config?.keep ?? 7),
    logger: log,
  });

  let timer = null;
  let running = false;

  /** 每小时看一眼：到点 + 今天还没备过 → 跑一次 */
  const tick = async () => {
    if (!enabled || running) return;
    if (new Date().getHours() < hour) return;
    if (await backup.backedUpToday()) return;

    running = true;
    try {
      await backup.run();
    } catch (error) {
      log.warn(`自动备份失败：${String(error)}`);
    } finally {
      running = false;
    }
  };

  if (enabled) {
    timer = setInterval(() => void tick(), CHECK_INTERVAL_MS);
    timer.unref?.();
    // 启动后先看一眼（重启可能错过当天的钟点）
    setTimeout(() => void tick(), 30_000).unref?.();
    log.info(`自动备份已启用（每天 ${hour} 点后第一拍 / 保留 ${backup.keep} 份）`);
  } else {
    log.info('自动备份已关闭（手动仍可用 backup_now）');
  }

  const disposers = [];

  const register = (def) => {
    try {
      disposers.push(ctx.tools.register(def));
    } catch (error) {
      log.warn(`${def.name} 注册失败：${String(error)}`);
    }
  };

  // ── backup_now（手动备份） ──
  register({
    name: 'backup_now',
    description:
      '手动备份一次（平时的数据每天会自动备，一般不用手动点）。' +
      '只备不可再生的：日记、知识库、待办、账本、喜好、能力记录、心情状态。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      try {
        const result = await backup.run();
        return (
          `备好了：${result.id}（${result.copied} 项，${(result.size / 1024).toFixed(1)} KB）` +
          (result.removed.length ? `；顺手清掉 ${result.removed.length} 份旧的。` : '。')
        );
      } catch (error) {
        return `没备成：${String(error?.message ?? error)}`;
      }
    },
  });

  // ── backup_list（看备份） ──
  register({
    name: 'backup_list',
    description: '看有哪些备份、最近一次是什么时候、占多大。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      const all = await backup.list();
      if (all.length === 0) return '还没有任何备份。';
      const lines = all.slice(0, 10).map((item) => {
        const at = item.at;
        const pad = (v) => String(v).padStart(2, '0');
        return `- ${item.id}（${at.getMonth() + 1}月${at.getDate()}日 ${pad(at.getHours())}:${pad(at.getMinutes())}，${(item.size / 1024).toFixed(1)} KB）`;
      });
      return `共 ${all.length} 份备份（保留最近 ${backup.keep} 份）：\n${lines.join('\n')}`;
    },
  });

  // 暴露给别的地方（周报 / 自检）
  try {
    ctx.provide?.('xiBackup', { backup, list: () => backup.list() });
  } catch (error) {
    log.warn(`xiBackup 服务注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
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
