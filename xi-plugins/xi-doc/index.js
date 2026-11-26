// @ts-check
/**
 * xi-doc —— 她能读他发来的文档了（等价搬自旧栈 `src/doc/read.ts`，35 号）
 *
 * 一期的边界（原样保留）：
 *   - 只读 `data/inbox` 与白名单目录内的**绝对**路径；`../` 与软链逃逸都拒；
 *   - PDF 按页、docx 取正文、纯文本直读；`.doc` / `.xlsx` / `.epub` 明确说不支持；
 *   - 扫描件 / 加密 PDF / 读不出字：如实说，**不编内容**；
 *   - 每分钟最多读几次（防她循环读同一份）。
 *
 * 开关默认**关**（旧栈 `DOC_READ_ENABLED=false`）：要用再打开——
 * 读文件是「他给的资料」这条线，不该开箱即开。
 */
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { readDocument } from './lib/read.js';
import { readGivenPdf } from './lib/pdf.js';

export const name = 'xi-doc';

export const Config = z.object({
  enabled: z
    .boolean()
    .default(String(process.env.DOC_READ_ENABLED ?? '').toLowerCase() === 'true')
    .description('文档读取总开关（默认关；开了她才能读 PDF / docx / 纯文本）'),
  dirs: z
    .string()
    .default(process.env.DOC_READ_DIRS ?? '')
    .description('白名单目录（绝对路径，逗号分隔）；data/inbox 永远允许'),
  maxMb: z
    .number()
    .default(Number(process.env.DOC_READ_MAX_MB ?? 20))
    .description('单文件上限（MB）'),
  pages: z
    .number()
    .default(Number(process.env.DOC_READ_PAGES ?? 30))
    .description('PDF 一次最多读多少页（不填 pages 时读前这么多页）'),
  maxChars: z
    .number()
    .default(Number(process.env.DOC_READ_MAX_CHARS ?? 6_000))
    .description('返回给模型的总字长上限'),
  perMinute: z
    .number()
    .default(Number(process.env.DOC_READ_PER_MINUTE ?? 5))
    .description('每分钟最多读几次'),

  // ---- pdf_read：他当场给路径就能读（与 doc_read 的白名单无关）----
  pdfEnabled: z
    .boolean()
    .default(String(process.env.DOC_PDF_ENABLED ?? 'true').toLowerCase() !== 'false')
    .description('PDF 直读开关（默认开：聊天里他把路径甩过来，我就读）'),
  pdfMaxMb: z
    .number()
    .default(Number(process.env.DOC_PDF_MAX_MB ?? 50))
    .description('单个 PDF 上限（MB）'),
  pdfPages: z
    .number()
    .default(Number(process.env.DOC_PDF_PAGES ?? 20))
    .description('不填 pages 时读前多少页'),
  pdfMaxChars: z
    .number()
    .default(Number(process.env.DOC_PDF_MAX_CHARS ?? 8000))
    .description('一次返回多少字上限'),
  pdfRenderMax: z
    .number()
    .default(Number(process.env.DOC_PDF_RENDER_MAX ?? 8))
    .description('扫描件 / 图页一次最多转成几张图'),
  pdfDpi: z
    .number()
    .default(Number(process.env.DOC_PDF_DPI ?? 140))
    .description('图页转图的分辨率（dpi）'),
  pdfPerMinute: z
    .number()
    .default(Number(process.env.DOC_PDF_PER_MINUTE ?? 5))
    .description('pdf_read 每分钟最多读几次'),
  pdfPython: z
    .string()
    .default(process.env.DOC_PDF_PYTHON ?? '')
    .description('渲染图页用的 Python 解释器；不填自动找 dsh 自带的'),
  pdfLibs: z
    .string()
    .default(process.env.DOC_PDF_LIBS ?? '')
    .description('pymupdf 所在目录；不填按 ~/.dsh/pdf/libs → 解释器自带找'),
});

export const inject = ['tools', 'xiCore'];

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-doc] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-doc] ${t}`),
  };

  const cfg = {
    enabled: false,
    dirs: '',
    maxMb: 20,
    pages: 30,
    maxChars: 6000,
    perMinute: 5,
    pdfEnabled: true,
    pdfMaxMb: 50,
    pdfPages: 20,
    pdfMaxChars: 8000,
    pdfRenderMax: 8,
    pdfDpi: 140,
    pdfPerMinute: 5,
    pdfPython: '',
    pdfLibs: '',
    ...(config ?? {}),
  };

  /*
   * 环境变量在 apply 时再确认一遍：插件模块可能比 xi-core 先被 import，
   * 那时 .env 还没进 process.env，schema 默认值已经算成 false 了（20261103 实测）。
   */
  if (String(process.env.DOC_READ_ENABLED ?? '').toLowerCase() === 'true') cfg.enabled = true;
  if (String(process.env.DOC_PDF_ENABLED ?? '').toLowerCase() === 'false') cfg.pdfEnabled = false;
  if (!String(cfg.dirs ?? '').trim() && String(process.env.DOC_READ_DIRS ?? '').trim()) {
    cfg.dirs = String(process.env.DOC_READ_DIRS);
  }

  /* ── pdf_read：他当场把路径甩过来，我就能读 ─────────────────────
   * 与 doc_read 分开：那条线要求文件先在 data/inbox / 白名单里，这条线路径本身就是许可。
   * 只读、不写他的目录；加密 / 太大 / 读不出字一律如实说。
   */
  /** @type {null | (() => void)} */
  let disposePdfTool = null;
  if (cfg.pdfEnabled === true) {
    const pdfOptions = {
      maxMb: Math.max(1, Number(cfg.pdfMaxMb)),
      pages: Math.max(1, Number(cfg.pdfPages)),
      maxChars: Math.max(500, Number(cfg.pdfMaxChars)),
      renderMax: Math.max(1, Number(cfg.pdfRenderMax)),
      dpi: Math.max(60, Math.min(300, Number(cfg.pdfDpi))),
      ...(String(cfg.pdfPython ?? '').trim() ? { python: String(cfg.pdfPython).trim() } : {}),
      ...(String(cfg.pdfLibs ?? '').trim() ? { pythonLibs: String(cfg.pdfLibs).trim() } : {}),
    };
    const pdfPerMinute = Math.max(1, Number(cfg.pdfPerMinute));
    let pdfWindowMinute = -1;
    let pdfWindowCount = 0;

    try {
      disposePdfTool = ctx.tools.register({
        name: 'pdf_read',
        description:
          '读他发来的那一份本地 PDF（只读，不改文件）：有文字层的按页给正文，扫描件 / 整页图转成图片并给出图片路径。' +
          '路径直接给完整路径，不用先放进 data/inbox。加密、读不出字、太大都会如实说。',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              maxLength: 500,
              description: 'PDF 的完整路径，例如 D:\\资料\\报告.pdf（他消息里给的那个）',
            },
            pages: {
              type: 'string',
              maxLength: 40,
              description: '只读哪几页：1-5 / 3 / 1,4,9；不填读前 20 页',
            },
            maxChars: {
              type: 'integer',
              minimum: 500,
              maximum: 20000,
              description: '最多返回多少字，不填用默认',
            },
          },
          required: ['path'],
        },
        output: {
          schema: { type: 'string' },
          render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
        },
        async execute(/** @type {any} */ args) {
          const minute = Math.floor(Date.now() / 60_000);
          if (minute !== pdfWindowMinute) {
            pdfWindowMinute = minute;
            pdfWindowCount = 0;
          }
          if (pdfWindowCount >= pdfPerMinute) {
            return `这一分钟读得有点多（上限 ${pdfPerMinute} 次），过一会儿再读。`;
          }
          pdfWindowCount += 1;

          try {
            return await readGivenPdf(
              {
                path: String(args?.path ?? ''),
                ...(args?.pages ? { pages: String(args.pages) } : {}),
                ...(args?.maxChars ? { maxChars: Number(args.maxChars) } : {}),
              },
              pdfOptions,
            );
          } catch (error) {
            log.warn(`pdf_read 挂了：${error instanceof Error ? error.message : String(error)}`);
            return `读这份 PDF 的时候出错了：${error instanceof Error ? error.message : String(error)}`;
          }
        },
      });
    } catch (error) {
      log.warn(`pdf_read 注册失败：${String(error)}`);
    }

    log.info(`PDF 直读已就绪：pdf_read（上限 ${pdfOptions.maxMb}MB，默认前 ${pdfOptions.pages} 页，图页一次最多转 ${pdfOptions.renderMax} 张）`);
  }

  // pdf_read 的清理单独挂：下面 doc_read 关着时会提前 return，不能指着那段
  ctx.on?.('dispose', () => {
    try {
      if (typeof disposePdfTool === 'function') disposePdfTool();
    } catch {
      /* 忽略 */
    }
  });

  if (cfg.enabled !== true) {
    log.info('文档读取没开（DOC_READ_ENABLED=false）——不注册 doc_read');
    return;
  }

  const repoRoot = String(core?.paths?.repoRoot ?? process.cwd());
  const inboxDir = path.join(repoRoot, 'data', 'inbox');
  const extraDirs = String(cfg.dirs)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const options = {
    inboxDir,
    extraDirs,
    maxMb: Math.max(1, Number(cfg.maxMb)),
    pages: Math.max(1, Number(cfg.pages)),
    maxChars: Math.max(500, Number(cfg.maxChars)),
  };
  const perMinute = Math.max(1, Number(cfg.perMinute));

  /** 每分钟调用窗口（防她循环读同一份） */
  let windowMinute = -1;
  let windowCount = 0;

  /** @type {null | (() => void)} */
  let disposeTool = null;
  try {
    disposeTool = ctx.tools.register({
      name: 'doc_read',
      description:
        '读他发来的文档（只读、不用审批）：PDF（带页码）/ docx / txt / md / csv / json。' +
        '文件要放在 data/inbox 或白名单目录。扫描件、加密 PDF、旧 .doc、表格会如实说读不了。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            maxLength: 300,
            description: 'data/inbox 下的文件名，或者白名单目录里的完整路径',
          },
          pages: {
            type: 'string',
            maxLength: 40,
            description: '只读哪几页：1-5 / 3 / 1,4,9；不填读前 30 页',
          },
          maxChars: {
            type: 'integer',
            minimum: 500,
            maximum: 20000,
            description: '最多返回多少字，不填用默认配置',
          },
        },
        required: ['path'],
      },
      output: {
        schema: { type: 'string' },
        render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
      },
      async execute(/** @type {any} */ args) {
        const minute = Math.floor(Date.now() / 60_000);
        if (minute !== windowMinute) {
          windowMinute = minute;
          windowCount = 0;
        }
        if (windowCount >= perMinute) {
          return `这一分钟读得有点多（上限 ${perMinute} 次），过一会儿再读。`;
        }
        windowCount += 1;

        try {
          return await readDocument(
            {
              path: String(args?.path ?? ''),
              ...(args?.pages ? { pages: String(args.pages) } : {}),
              ...(args?.maxChars ? { maxChars: Number(args.maxChars) } : {}),
            },
            options,
          );
        } catch (error) {
          log.warn(`doc_read 挂了：${error instanceof Error ? error.message : String(error)}`);
          return `读这份的时候出错了：${error instanceof Error ? error.message : String(error)}`;
        }
      },
    });
  } catch (error) {
    log.warn(`doc_read 注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof disposeTool === 'function') disposeTool();
    } catch {
      /* 忽略 */
    }
  });

  log.info(`文档读取已就绪：doc_read（inbox=${inboxDir}，白名单 ${extraDirs.length} 个目录，每分钟 ≤${perMinute} 次）`);
}