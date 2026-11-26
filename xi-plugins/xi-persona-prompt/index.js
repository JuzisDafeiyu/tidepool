// @ts-check
/**
 * xi-persona-prompt —— 让 dsh 里的 agent 是「汐」。
 *
 * 做法：把人格文案注册成 systemPrompt 的一个段。
 * 挂进 `xi` preset 后，该 preset 建出来的 agent（QQ 会话、dsh 界面里新开的会话）都带着这段人格，
 * 也就是「从头到尾只有一个汐」。
 *
 * 文案来源：`persona.md` —— **它就是人格真源**（C3：已从旧栈搬进 xi-*），本插件运行时只读它。
 * 迁移期旧栈 `src/prompts/companion.prompt.ts` 还在，两边要对账就 `node xi-plugins/tools/build-persona.mjs`；
 * 切主后旧栈删掉，人格只改 `persona.md`。
 *
 * 占位符（与原 buildCompanionSystemPrompt 一致）：
 *   {{BOT_NAME}} {{OWNER_LABEL}} {{ADDRESS_HINT}} {{BOT_APPEARANCE}}
 *   {{STICKER_SECTION}} {{IMAGE_SECTION}}
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import z from '@deepseek-ai/schemastery';

export const name = 'xi-persona-prompt';

/** 配置 schema：UI 面板里改（人格的最外层可调项） */
export const Config = z.object({
  botName: z.string().default('大肥鱼').description('外号 / 群名片名（真名「汐」在人格文案里）'),
  ownerName: z.string().default('橘子').description('对用户的称呼'),
  appearance: z.string().default('').description('外形设定（留空用内置立绘描述）'),
  stickerEnabled: z.boolean().default(false).description('表情包能力已挂（没有就把那段换成「没开」）'),
  imageEnabled: z.boolean().default(false).description('画图能力已挂'),
  order: z.number().default(0).description('人格段在提示词里的序号（0 = 最靠前）'),
});

export const inject = ['systemPrompt'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PERSONA_FILE = path.join(HERE, 'persona.md');

const DEFAULTS = {
  /** 外号 / 群名片名（真名「汐」在人格文案里） */
  botName: process.env.BOT_NAME?.trim() || '大肥鱼',
  /** 对用户的称呼 */
  ownerName: process.env.OWNER_NAME?.trim() || '橘子',
  /** 外形设定，留空用内置立绘描述 */
  appearance: process.env.BOT_APPEARANCE?.trim() || '',
  /** 表情包 / 画图能力是否已挂（没有就把对应段换成「没开」，别让她承诺做不到的事） */
  stickerEnabled: false,
  imageEnabled: false,
  /** 段文字在提示词里的序号（0 = 仅次于 harness 身份，先于其余指导） */
  order: 0,
  /** true = 这段就是完整系统提示词（不叠加 harness 身份 / 部署 persona） */
  complete: true,
};

/** 表情包没开时的占位（与 src/prompts/index.ts 的 DISABLED_STICKER 逐字一致） */
const DISABLED_STICKER = '【表情包】现在还没开通表情包库：别发 [表情:…] 标记，也别提要发表情。';
/** 画图没开时的占位（与 src/prompts/index.ts 的 DISABLED_IMAGE 逐字一致） */
const DISABLED_IMAGE = '【画图】现在画图能力没开：别人要你画，就说「这个我现在还画不了」，绝不承诺能画。';

/** 按 `<!-- ---- NAME ---- -->` 把 persona.md 切段 */
function loadParts(file) {
  const text = fs.readFileSync(file, 'utf8');
  const re = /<!--\s*----\s*([A-Z_]+)\s*----\s*-->/g;
  const marks = [];
  let match;
  while ((match = re.exec(text)) !== null) marks.push({ key: match[1], end: match.index + match[0].length });

  const parts = {};
  marks.forEach((mark, i) => {
    const stop = i + 1 < marks.length ? text.lastIndexOf('<!--', marks[i + 1].end) : text.length;
    parts[mark.key] = text.slice(mark.end, stop).trim();
  });
  return parts;
}

/** split/join 替换（不用正则，避免值里的 $ 被当替换模式） */
function render(template, vars) {
  return Object.entries(vars).reduce((text, [key, value]) => text.split(`{{${key}}}`).join(value), template);
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-persona] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-persona] ${t}`),
    error: (t) => ctx.logger?.error?.(`[xi-persona] ${t}`),
    debug: () => {},
  };

  let parts;
  try {
    parts = loadParts(PERSONA_FILE);
  } catch (error) {
    log.error(`读不到人格文案 ${PERSONA_FILE}：${String(error)}（人格真源就是这个文件，检查它是否在）`);
    return;
  }

  if (!parts.COMPANION_SYSTEM_PROMPT_TEMPLATE) {
    log.error('persona.md 里没有 COMPANION_SYSTEM_PROMPT_TEMPLATE 段（人格真源被改坏了，检查四段标记是否齐全）');
    return;
  }

  const ownerName = String(cfg.ownerName ?? '').trim();
  const ownerLabel = ownerName && ownerName !== '你' ? ownerName : '他';
  const addressHint = ownerName && ownerName !== '你' ? `叫他「${ownerName}」` : '用自然的称呼';

  const text = render(parts.COMPANION_SYSTEM_PROMPT_TEMPLATE, {
    BOT_NAME: String(cfg.botName ?? '大肥鱼'),
    OWNER_LABEL: ownerLabel,
    ADDRESS_HINT: addressHint,
    BOT_APPEARANCE: String(cfg.appearance ?? '').trim() || parts.DEFAULT_BOT_APPEARANCE || '',
    STICKER_SECTION: cfg.stickerEnabled === false ? DISABLED_STICKER : (parts.STICKER_SECTION ?? ''),
    IMAGE_SECTION: cfg.imageEnabled === false ? DISABLED_IMAGE : (parts.IMAGE_SECTION ?? ''),
  });

  // complete=true 时这段就是完整提示词；不支持就退回普通段（不阻塞加载）
  let mode = 'complete';
  let dispose = null;
  try {
    dispose = ctx.systemPrompt.section({ name: 'xi:persona', order: cfg.order, text, complete: cfg.complete === true });
  } catch (error) {
    mode = 'section';
    log.warn(`complete 段注册失败（${String(error)}），退回普通段`);
    try {
      dispose = ctx.systemPrompt.section({ name: 'xi:persona', order: cfg.order, text });
    } catch (error2) {
      log.error(`人格段注册失败：${String(error2)}`);
      return;
    }
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof dispose === 'function') dispose();
    } catch {
      /* 忽略 */
    }
  });

  log.info(`人格段已注册 mode=${mode} ${text.length} 字 botName=${cfg.botName} ownerName=${ownerName || '(空)'}`);
}
