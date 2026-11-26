// @ts-check
/**
 * xi-presence —— 在场感：她想看的时候，看一眼橘子最近在忙什么。
 *
 * 照旧栈 `src/presence/desktop-watch.ts` 的口径：
 *   **按需看一眼，不是定时采样**——「每 60 秒必须看一眼」是机器行为，一个真人不会按表瞄你。
 *   所以这里只提供 `presence_peek` 工具：谁需要谁调，调一次看一次，看完就完。
 *
 * 隐私（照 `redact.ts` 的三条）：
 *   1. 只报**文件名/相对路径**，不读内容；
 *   2. 一律截断；
 *   3. 不报"他在跟谁聊天""浏览器在看什么"这类东西——只报工作区里的文件动静。
 *
 * 与旧栈的差别：旧栈读**前台窗口标题**（要 Windows API），这里读**工作区最近改动的文件**。
 * 后者她本来就能用 ls 看到，所以不增加隐私面，也更轻。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import z from '@deepseek-ai/schemastery';

export const name = 'xi-presence';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  minutes: z.number().default(30).description('默认往回看多少分钟'),
  limit: z.number().default(6).description('最多列几个文件'),
});

export const inject = ['tools', 'xiCore'];

/** 不扫的目录：依赖、版本库、运行时数据、构建产物 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'dist', '.idea', '.codebuddy', 'logs']);

/** 最多扫多少个文件就停（防止大仓库卡住） */
const MAX_SCAN = 3000;

/**
 * 扫工作区里最近改动过的文件。
 * @returns {Promise<{rel:string, mtime:number}[]>}
 */
export async function recentFiles(root, minutes, limit) {
  const cutoff = Date.now() - minutes * 60_000;
  const out = [];
  let scanned = 0;

  async function walk(dir, depth) {
    if (depth > 6 || scanned >= MAX_SCAN) return;
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned >= MAX_SCAN) return;
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      scanned += 1;
      const stat = await fs.stat(full).catch(() => null);
      if (stat && stat.mtimeMs >= cutoff) {
        out.push({ rel: path.relative(root, full).replace(/\\/g, '/'), mtime: stat.mtimeMs });
      }
    }
  }

  await walk(root, 0);
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

/** 「3 分钟前」这种人话 */
export function ago(ms) {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-presence] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-presence] ${t}`),
  };

  const root = core?.paths?.repoRoot ?? path.resolve(HERE, '../..');
  const defaultMinutes = Number(config?.minutes ?? 30);
  const defaultLimit = Number(config?.limit ?? 6);

  let dispose = null;
  try {
    dispose = ctx.tools.register({
      name: 'presence_peek',
      description:
        '看一眼橘子最近在忙什么（工作区里最近改动过的文件）。' +
        '闲下来想知道他在干嘛、或者想找个话头的时候可以看；不想看就不看，没人规定必须看。' +
        '只告诉你文件名和多久前，不读内容。',
      parameters: {
        type: 'object',
        properties: {
          minutes: { type: 'number', description: `往回看多少分钟（默认 ${defaultMinutes}）` },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args) {
        const minutes = Math.min(24 * 60, Math.max(5, Number(args?.minutes ?? defaultMinutes)));
        try {
          const files = await recentFiles(root, minutes, defaultLimit);
      // 她注意到他在忙：桌宠那边抬头看一眼（旧栈 pushAttention 的口径；没开桌宠就是 no-op）
      try {
        ctx.get?.('xiLive2d', false)?.attention?.('working');
      } catch {
        /* 桌宠没开不影响看一眼 */
      }
          // 她做过的事记一笔（经历）：以后「你最近常看他」有依据
          try {
            ctx.get?.('xiMemory', false)?.noteExperience?.({
              kind: 'peek',
              title: '他在忙什么',
              detail:
                files.length > 0
                  ? `${files.length} 个文件：${files.slice(0, 3).map((file) => file.rel).join('、')}`
                  : '没看到他在动文件',
              source: 'presence',
            });
          } catch {
            /* 记经历失败不影响这次看 */
          }
          if (files.length === 0) {
            return `他最近 ${minutes} 分钟好像没动过工作区里的文件（可能在忙别的、也可能在歇着）。`;
          }
          return (
            `他最近 ${minutes} 分钟碰过这些文件：\n` +
            files.map((file) => `- ${file.rel}（${ago(file.mtime)}）`).join('\n') +
            '\n（只看到文件名，没看内容）'
          );
        } catch (error) {
          log.warn(`presence_peek 失败：${String(error)}`);
          return '这会儿看不到他在干嘛。';
        }
      },
    });
    log.info(`在场感已就绪：presence_peek（扫 ${root}）`);
  } catch (error) {
    log.warn(`presence_peek 注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof dispose === 'function') dispose();
    } catch {
      /* 忽略 */
    }
  });
}
