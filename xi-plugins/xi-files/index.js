// @ts-check
/**
 * xi-files —— 她手里的「删」。
 *
 * 读 / 写 / 改 / 找文件由宿主自带的 `read` / `write` / `edit` / `glob` / `grep` 干
 * （`@deepseek-ai/dsh-tool-fs` 与 `dsh-tool-fs-search`，挂在 agent preset 里）；
 * 宿主**没有删文件**这一项，而这个插件只补这一个工具。
 *
 * 为什么是「软删」而不是 `rm`：删东西收不回来，她又是在自己的仓库里干活，
 * 一次手滑把插件删了，线上那个她就哑了。所以删 = 移进 `<repoRoot>/data/trash/`，
 * 文件名带时间戳，她随时能说「把刚才那个拿回来」。真要彻底清，橘子自己去清回收站。
 *
 * 边界（硬护栏，不交给模型判断）：
 *   - 只删**文件**，不删目录（目录要删先清空里面的东西，一层层来）；
 *   - 只能删仓库里的东西（真实路径必须在 repoRoot 内，防软链逃逸到 C:\Windows）；
 *   - 不删 `.git/`、不删 `data/trash/` 自己。
 */
import { mkdir, rename, stat, realpath } from 'node:fs/promises';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';

export const name = 'xi-files';

export const Config = z.object({
  enabled: z.boolean().default(true).description('删文件工具开关（默认开）'),
  trashDir: z.string().default('').description('软删目录；不填 = <仓库>/data/trash'),
});

export const inject = ['tools', 'xiCore'];

/** @param {string} target @param {string} base */
function isInside(target, base) {
  const t = target.toLowerCase();
  const b = base.toLowerCase().replace(/[\\/]+$/, '');
  return t === b || t.startsWith(b + path.sep) || t.startsWith(`${b}/`);
}

/** 目录名时间戳：20261110-165830 */
function stamp(now = new Date()) {
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

/**
 * 软删一个文件（**纯逻辑，自检直接测**）。返回给人看的一句话。
 *
 * @param {string} raw 用户给的路径（仓库内相对路径或完整路径）
 * @param {{ repoRoot: string, trashRoot: string }} options
 * @returns {Promise<string>}
 */
export async function softDelete(raw, options) {
  const repoRoot = path.resolve(options.repoRoot);
  const trashRoot = path.resolve(options.trashRoot);
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^["'“”]|["'“”]$/g, '');
  if (!cleaned) return '要说清删哪个文件。';

  const target = path.resolve(repoRoot, cleaned);
  const info = await stat(target).catch(() => null);
  if (!info) return `没找到：${cleaned}`;
  if (info.isDirectory()) {
    return '目录我不删（里面可能还有东西）。要清空就先一个一个删里面的文件，再删目录。';
  }
  if (!info.isFile()) return `${cleaned} 不是普通文件，我不动它。`;

  // 真实路径也要在仓库里：防软链把「删一个文件」变成删仓库外的东西。
  // 仓库根 / 回收站也先 realpath：Windows 8.3 短名（ADMINI~1）会让「展开后的文件路径」
  // 跟「没展开的目录」比不相等——那会让 .git 的保护失效（20261110 自检踩到）。
  const real = (await realpath(target).catch(() => '')) || target;
  const realRoot = (await realpath(repoRoot).catch(() => '')) || repoRoot;
  const realTrash = (await realpath(trashRoot).catch(() => '')) || trashRoot;
  if (!isInside(real, realRoot)) {
    return `这个路径不在仓库里（真实路径：${real}），我不删仓库外的文件。`;
  }
  if (isInside(real, path.join(realRoot, '.git')) || isInside(real, realTrash)) {
    return '这个位置我不动（.git 和回收站本身）。';
  }

  const name = path.basename(real);
  const dest = path.join(trashRoot, `${stamp()}-${name}`);
  try {
    await mkdir(trashRoot, { recursive: true });
    await rename(real, dest);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `删的时候出错了（${message}）。这个文件还在原处。`;
  }

  const rel = path.relative(repoRoot, dest).split(path.sep).join('/');
  return `删了：${path.relative(repoRoot, real).split(path.sep).join('/')}（放进了 ${rel}，要拿回来就说一声）`;
}

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-files] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-files] ${t}`),
  };

  const enabled = config?.enabled !== false;
  if (!enabled) {
    log.info('删文件工具没开（xi-files.enabled=false）');
    return;
  }

  const repoRoot = path.resolve(String(core?.paths?.repoRoot ?? process.cwd()));
  const trashRoot = path.resolve(String(config?.trashDir ?? '').trim() || path.join(repoRoot, 'data', 'trash'));

  /** @type {null | (() => void)} */
  let dispose = null;
  try {
    dispose = ctx.tools.register({
      name: 'file_delete',
      description:
        '删一个文件（软删：移进回收站，能拿回来）。只删文件、不删目录；只能删仓库里的东西；不碰 .git。' +
        '删之前先确认删的是哪个——删错了说一声「拿回来」就行。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            maxLength: 500,
            description: '要删的文件路径（仓库内的相对路径或完整路径）',
          },
        },
        required: ['path'],
      },
      output: {
        schema: { type: 'string' },
        render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
      },
      async execute(/** @type {any} */ args) {
        try {
          return await softDelete(String(args?.path ?? ''), { repoRoot, trashRoot });
        } catch (error) {
          log.warn(`file_delete 挂了：${error instanceof Error ? error.message : String(error)}`);
          return `删的时候出错了：${error instanceof Error ? error.message : String(error)}`;
        }
      },
    });
  } catch (error) {
    log.warn(`file_delete 注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof dispose === 'function') dispose();
    } catch {
      /* 忽略 */
    }
  });

  log.info(`删文件工具已就绪：file_delete（回收站 ${path.relative(repoRoot, trashRoot) || trashRoot}）`);
}