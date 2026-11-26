// @ts-check
/**
 * xi-skills —— 过程技能（等价搬自旧栈 `src/skills/procedure-*.ts`）
 *
 * 存的是「怎么做事」：目标 + 步骤（自然语言）+ 成功判据。
 * 旧 UI 脚本那套（坐标 / resourceId）**不搬**——UI 一改版就全废，而且新栈也没那套控件。
 *
 * 闭环：先查 → 没有就自己摸索 → 做成了存草稿 → **真跑通才转正** → 下次照做 → 不对就改/删 → 长期不用休眠。
 *
 * 默认关（旧栈 `SKILLS_PROCEDURE_ENABLED=false`）：技能是她自己攒的东西，先让她自己开口要。
 */
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { renderSkill as renderSkillOf } from './lib/render.js';
import { createProcedureStore } from './lib/store.js';
import { checkEvidence } from './lib/verify.js';

export const name = 'xi-skills';

export const Config = z.object({
  enabled: z
    .boolean()
    .default(String(process.env.SKILLS_PROCEDURE_ENABLED ?? '').toLowerCase() === 'true')
    .description('过程技能总开关（默认关；开了才挂 skill_* 工具）'),
  dir: z
    .string()
    .default(process.env.SKILLS_DIR || 'data/skills')
    .description('技能库目录（相对仓库根）：procedures.json 落在里面'),
});

export const inject = ['tools', 'xiCore'];

/**
 * 一条技能展开成「怎么做」（旧栈 renderSkill 逐字）
 * @param {any} item
 */
export const renderSkill = renderSkillOf;

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-skills] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-skills] ${t}`),
  };

  const cfg = { enabled: false, dir: 'data/skills', ...(config ?? {}) };
  // apply 时再确认一遍环境变量：插件模块可能比 xi-core 先被 import，那时 .env 还没生效（20261103）
  if (String(process.env.SKILLS_PROCEDURE_ENABLED ?? '').toLowerCase() === 'true') cfg.enabled = true;
  if (cfg.enabled !== true) {
    log.info('过程技能没开（SKILLS_PROCEDURE_ENABLED=false）——不注册 skill_*');
    return;
  }

  const repoRoot = String(core?.paths?.repoRoot ?? process.cwd());
  const dir = path.isAbsolute(String(cfg.dir)) ? String(cfg.dir) : path.join(repoRoot, String(cfg.dir));
  const store = createProcedureStore({ file: path.join(dir, 'procedures.json'), logger: log });
  const ownerId = String(core?.ownerQq ?? 'owner');

  void store.init();

  const textOutput = {
    schema: { type: 'string' },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
  };

  /** @type {Array<() => void>} */
  const disposers = [];
  const register = (/** @type {any} */ definition) => {
    try {
      disposers.push(ctx.tools.register({ ...definition, output: textOutput }));
    } catch (error) {
      log.warn(`${definition.name} 注册失败：${String(error)}`);
    }
  };

  register({
    name: 'skill_recall',
    description: '想知道自己会不会做某件事，就查一下（对得上就照方法做，省得从头试）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 60, description: '要做什么，比如「发空间动态」「给视频加字幕」' },
      },
      required: ['query'],
    },
    async execute(/** @type {any} */ args) {
      const query = String(args?.query ?? '').trim();
      const hits = store.search(query, ownerId);
      if (hits.length === 0) return `没学过「${query}」这类事。要自己试就试，做成了记得存下来（skill_save）。`;
      return hits.slice(0, 3).map(renderSkill).join('\n\n');
    },
  });

  register({
    name: 'skill_list',
    description: '看自己会做什么（技能清单）。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const items = store.list();
      if (items.length === 0) return '技能库是空的。';
      const lines = items.map(
        (/** @type {any} */ item) =>
          `- [${String(item.skillId).slice(0, 8)}] ${item.name}（${item.status}，跑通 ${item.successCount} 次）：${item.goal}`,
      );
      return `你会做的事（${items.length} 条）：\n${lines.join('\n')}`;
    },
  });

  register({
    name: 'skill_save',
    description:
      '把「以后还会做」的事存成方法：目标 + 步骤（自然语言，不写坐标）+ 成功判据。存下来是草稿，真跑通才转正。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', maxLength: 40, description: '技能名，比如「发空间动态」' },
        goal: { type: 'string', maxLength: 200, description: '目标：要做到什么' },
        steps: {
          type: 'array',
          items: { type: 'string', maxLength: 300 },
          minItems: 1,
          maxItems: 20,
          description: '过程步骤（自然语言，不写坐标 / 控件 id）',
        },
        successCriteria: { type: 'string', maxLength: 200, description: '怎么算做成了（写得能看见最好：屏幕上会出现什么字）' },
        aliases: { type: 'array', items: { type: 'string', maxLength: 20 }, maxItems: 5, description: '别名 / 别的叫法' },
        source: { type: 'string', enum: ['self', 'taught'], description: 'taught = 他一步步教你的；自己摸索的不填' },
        verify: {
          type: 'object',
          description: '判据里能看见的那部分（可选）：填了之后 skill_done 会核对 evidence',
          properties: {
            text: { type: 'string', maxLength: 120, description: '做成时屏幕上应该能看到的字' },
            absent: { type: 'string', maxLength: 120, description: '做成时屏幕上不该再出现的字' },
          },
          additionalProperties: false,
        },
      },
      required: ['name', 'goal', 'steps', 'successCriteria'],
    },
    async execute(/** @type {any} */ args) {
      const item = store.save(
        {
          name: String(args?.name ?? ''),
          goal: String(args?.goal ?? ''),
          steps: Array.isArray(args?.steps) ? args.steps.map((s) => String(s)) : [],
          successCriteria: String(args?.successCriteria ?? ''),
          aliases: Array.isArray(args?.aliases) ? args.aliases.map((a) => String(a)) : [],
          source: args?.source === 'taught' ? 'taught' : 'self',
          ...(args?.verify ? { verify: args.verify } : {}),
        },
        ownerId,
      );
      log.info(`技能存草稿：${item.name}`);
      return `记下了「${item.name}」（草稿）。下次真跑通一次才会转正。`;
    },
  });

  register({
    name: 'skill_update',
    description: '发现方法不对 / 过时了，就改它。也能用来手动转正（status=active）或标停用。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '技能编号（清单里方括号前 8 位）' },
        name: { type: 'string', maxLength: 40 },
        goal: { type: 'string', maxLength: 200 },
        steps: { type: 'array', items: { type: 'string', maxLength: 300 }, minItems: 1, maxItems: 20 },
        successCriteria: { type: 'string', maxLength: 200 },
        aliases: { type: 'array', items: { type: 'string', maxLength: 20 }, maxItems: 5 },
        status: { type: 'string', enum: ['draft', 'active', 'dormant'] },
        source: { type: 'string', enum: ['self', 'taught'] },
        verify: { type: 'object', properties: { text: { type: 'string', maxLength: 120 }, absent: { type: 'string', maxLength: 120 } } },
      },
      required: ['id'],
    },
    async execute(/** @type {any} */ args) {
      /** @type {any} */
      const patch = {};
      for (const key of ['name', 'goal', 'steps', 'successCriteria', 'aliases', 'status', 'source', 'verify']) {
        if (args?.[key] !== undefined) patch[key] = args[key];
      }
      const item = store.update(String(args?.id ?? ''), patch, ownerId);
      if (!item) return `没找到这条技能（${String(args?.id ?? '')}）。`;
      return `改好了：${item.name}（${item.status}）。`;
    },
  });

  register({
    name: 'skill_delete',
    description: '这条方法已经没用了：删掉。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '技能编号（清单里方括号前 8 位）' } },
      required: ['id'],
    },
    async execute(/** @type {any} */ args) {
      const id = String(args?.id ?? '');
      const item = store.remove(id, ownerId);
      if (!item) return `没找到这条技能（${id}）。`;
      return `删掉了：${item.name}。`;
    },
  });

  register({
    name: 'skill_done',
    description: '照方法做完、真做成了：记一次成功；草稿会转正。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '技能编号（清单里方括号前 8 位）' },
        note: {
          type: 'string',
          maxLength: 200,
          description: '这次做得怎么样（跟上次不一样的地方 / 顺手不顺手），下次会被带出来',
        },
        evidence: {
          type: 'string',
          maxLength: 300,
          description: '这条技能写明了「能看到什么才算成」时必填：把你看到的那句写进来',
        },
      },
      required: ['id'],
    },
    async execute(/** @type {any} */ args) {
      const id = String(args?.id ?? '');
      const item = store.find(id, ownerId);
      if (!item) return `没找到这条技能（${id}）。`;

      // 判据里能机器验的那部分：她说成了，但看不到该看到的东西，就不给记成功。
      // （只核对她自己写下的 evidence，验的是「她真看见了」而不是「她觉得自己行了」。）
      const denied = checkEvidence(item, args?.evidence ? String(args.evidence) : undefined);
      if (denied) return denied;

      const updated = store.markSuccess(id, ownerId, args?.note ? String(args.note) : undefined);
      if (!updated) return `没找到这条技能（${id}）。`;
      const suffix = updated.lastNote ? `（记下了：${updated.lastNote}）` : '';
      return `跑通了：${updated.name}（现在 ${updated.successCount} 次，状态 ${updated.status}）。${suffix}`;
    },
  });

  register({
    name: 'skill_fail',
    description:
      '照方法试了但没做成：记一笔失败。跑不通的方法会被降下去，不会一直占着清单；改了方法记得用 skill_update。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '技能编号（清单里方括号前 8 位）' },
        note: { type: 'string', maxLength: 200, description: '卡在哪一步 / 为什么没成，一句话，下次 recall 会带出来' },
      },
      required: ['id'],
    },
    async execute(/** @type {any} */ args) {
      const id = String(args?.id ?? '');
      const item = store.markUsed(id, ownerId, args?.note ? String(args.note) : undefined);
      if (!item) return `没找到这条技能（${id}）。`;
      const suffix = item.lastNote ? `（记下了：${item.lastNote}）` : '';
      return `记下了：${item.name} 这次没成（累计失败 ${item.failCount} 次）。下次换个法子，或者直接改它。${suffix}`;
    },
  });

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  try {
    ctx.provide?.('xiSkills', {
      /** 每轮注入的清单（旧栈 renderRoster 同款；空串 = 宿主当没这段） */
      renderRoster: () => {
        try {
          return store.renderRoster(ownerId);
        } catch {
          return '';
        }
      },
      list: (status) => store.list(status),
      find: (idOrName) => store.find(idOrName, ownerId),
    });
  } catch (error) {
    log.warn(`provide('xiSkills') 失败：${String(error)}`);
  }

  log.info(`过程技能已就绪：7 个 skill_* 工具（库 ${path.join(dir, 'procedures.json')}）`);
}