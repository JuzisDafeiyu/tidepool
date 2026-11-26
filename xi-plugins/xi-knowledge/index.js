// @ts-check
/**
 * xi-knowledge —— 她的手边资料 + 她自己的自学笔记。
 *
 * 两套东西、两个出口（照旧栈口径，别混）：
 *   - `kb_search` / `kb_list` / `kb_write`：**整理别人给的资料**（我的世界 wiki、攻略…），能写任意库；
 *   - `learn_note`：**我自己看明白的事**，只写「自学」一个库，外部内容污染不到人工资料库。
 *
 * 分类：`learn_note` 可以带一个可选的 `category`（落成子目录 `自学/<分类>/`）。
 * 不枚举分类、不建分类清单——一旦有清单就会长出「还有哪类没学」（AGENCY 1、5 章）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { KnowledgeStore } from './lib/store.js';
import { KnowledgeWriter } from './lib/writer.js';
import { KnowledgeLearner } from './lib/learn.js';
import { listSkills, skillRoot, toSkillName, writeSkill } from './lib/skill.js';

export const name = 'xi-knowledge';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const inject = ['tools', 'xiCore'];

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  dir: z.string().default('').description('知识库根目录（留空 = <仓库>/data/knowledge）'),
  learnKb: z.string().default('自学').description('自学笔记落在哪个库'),
  topK: z.number().default(5).description('每次检索返回几条'),
  minScore: z.number().default(0.15).description('低于这个分数不返回'),
});

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-knowledge] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-knowledge] ${t}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const rawDir = config?.dir || path.join(dataRoot, 'knowledge');
  const dir = path.isAbsolute(rawDir) ? rawDir : path.join(dataRoot, rawDir);

  const topK = Number(config?.topK ?? 5);
  const minScore = Number(config?.minScore ?? 0.15);

  const store = new KnowledgeStore({ dir, topK, minScore });
  const writer = new KnowledgeWriter({ dir, logger: log });
  const learner = new KnowledgeLearner({
    dir,
    kb: config?.learnKb ?? '自学',
    maxChars: 4000,
    rosterMax: 12,
    logger: log,
  });

  void learner.init().catch((error) => log.warn(`自学库初始化失败：${String(error)}`));

  const disposers = [];

  /** 统一注册：返回字符串的工具 */
  const register = (def) => {
    try {
      disposers.push(ctx.tools.register(def));
    } catch (error) {
      log.warn(`${def.name} 注册失败：${String(error)}`);
    }
  };

  // ── kb_search ──
  register({
    name: 'kb_search',
    description:
      '查本地知识库（我的世界资料：物品/合成/方块/生物/玩法；杀戮尖塔资料：卡牌/遗物/药水/怪物；也包括你自己写的「自学」笔记）。' +
      '遇到「怎么做 / 要什么材料 / 这怪怎么打 / 这牌什么效果」这类具体资料问题先查它，比上网快。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要查什么，像「铁镐 合成」「僵尸 打法 掉落」这样写关键词' },
        kb: { type: 'string', description: '只查某个库（可选，如 minecraft / 自学）' },
        limit: { type: 'number', description: '返回几条，默认 5' },
      },
      required: ['query'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const query = String(args?.query ?? '').trim();
      if (!query) return '要查什么？给个关键词。';
      try {
        const hits = await store.search(query, Number(args?.limit ?? topK), args?.kb);
        if (hits.length === 0) return `本地资料里没查到「${query}」。查不到就直说没查到，别编。`;
        return hits
          .map((hit) => `【${hit.kb}·${hit.title}｜${hit.section}】\n${hit.text.slice(0, 400)}`)
          .join('\n\n');
      } catch (error) {
        log.warn(`kb_search 失败：${String(error)}`);
        return '资料这会儿翻不开，先自己想。';
      }
    },
  });

  // ── kb_list ──
  register({
    name: 'kb_list',
    description:
      '看有哪些知识库、各自是干什么的、各有几篇。' +
      '想知道某个库里都有哪些篇（改/删/看全文之前要文件名），就传上库名。',
    parameters: {
      type: 'object',
      properties: {
        kb: { type: 'string', description: '传了就列出这个库里的篇目（含分类），不传就只列库' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const kb = String(args?.kb ?? '').trim();
      if (!kb) {
        const kbs = await writer.listKbs().catch(() => []);
        if (kbs.length === 0) return '还没有任何知识库。';
        return kbs.map((item) => `- ${item.name}（${item.files} 篇）${item.desc ? `：${item.desc}` : ''}`).join('\n');
      }
      const files = await writer.listFiles(kb).catch(() => []);
      if (files.length === 0) return `「${kb}」还是空的。`;
      return files
        .map((item) => `- ${item.rel}${item.category ? `（分类：${item.category}）` : ''}：${item.title}`)
        .join('\n');
    },
  });

  // ── kb_get（看全文） ──
  register({
    name: 'kb_get',
    description: '看某一篇的全文。文件名从 kb_list 或 kb_search 的结果里拿。',
    parameters: {
      type: 'object',
      properties: {
        kb: { type: 'string', description: '哪个库' },
        file: { type: 'string', description: '相对路径（含分类），如 软件/npm换源.md' },
      },
      required: ['kb', 'file'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      try {
        return await writer.get(String(args?.kb ?? ''), String(args?.file ?? ''));
      } catch {
        return `没有这篇：${args?.kb}/${args?.file}`;
      }
    },
  });

  // ── kb_update（改，旧版备份） ──
  register({
    name: 'kb_update',
    description: '发现知识不对 / 过时了：改它（旧版会备份到 _history，改错了能找回来）。',
    parameters: {
      type: 'object',
      properties: {
        kb: { type: 'string', description: '哪个库' },
        file: { type: 'string', description: '相对路径（含分类），如 软件/npm换源.md' },
        text: { type: 'string', description: '新的正文（会替换掉原来的正文）' },
        title: { type: 'string', description: '新标题，可选' },
      },
      required: ['kb', 'file', 'text'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      try {
        const rel = await writer.update(String(args?.kb ?? ''), String(args?.file ?? ''), String(args?.text ?? ''), args?.title);
        await store.load();
        return `改好了：${rel}（旧版在 _history 里）。`;
      } catch (error) {
        return `改不了：${String(error?.message ?? error)}`;
      }
    },
  });

  // ── kb_delete（软删） ──
  register({
    name: 'kb_delete',
    description: '知识错了 / 没用了：删掉（软删，移到 _trash 还能恢复）。',
    parameters: {
      type: 'object',
      properties: {
        kb: { type: 'string', description: '哪个库' },
        file: { type: 'string', description: '相对路径（含分类）' },
      },
      required: ['kb', 'file'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      try {
        await writer.remove(String(args?.kb ?? ''), String(args?.file ?? ''));
        await store.load();
        return `删掉了：${args?.file}（移到 _trash，想恢复还能找回来）。`;
      } catch (error) {
        return `删不了：${String(error?.message ?? error)}`;
      }
    },
  });

  // ── kb_write ──
  register({
    name: 'kb_write',
    description: '把学会的东西写进知识库（判断「以后还会用」才记，别记流水账）。已有的同名篇会被覆盖，旧版自动备份。',
    parameters: {
      type: 'object',
      properties: {
        kb: { type: 'string', description: '写进哪个库' },
        title: { type: 'string', description: '这篇的标题' },
        text: { type: 'string', description: '正文（可以分小节，用 markdown）' },
        category: { type: 'string', description: '可选分类（落成子目录），不写就放库根' },
      },
      required: ['kb', 'title', 'text'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const kb = String(args?.kb ?? '').trim();
      const title = String(args?.title ?? '').trim();
      const text = String(args?.text ?? '').trim();
      if (!kb || !title || !text) return '库名、标题、正文都要有。';
      try {
        await writer.createKb(kb, '').catch(() => {});
        const result = await writer.write(kb, title, text, args?.category);
        await store.load();
        return `写进「${kb}」了：${result.rel}`;
      } catch (error) {
        log.warn(`kb_write 失败：${String(error)}`);
        return '写不进去，待会儿再试。';
      }
    },
  });

  // ── learn_note（她自己学的，只写「自学」库） ──
  register({
    name: 'learn_note',
    description:
      '学到一件事、觉得以后还会用到，就把它记进你自己的「自学」笔记（不是流水账：只记你想留下来的）。' +
      '同一主题再写一次会覆盖旧那篇（老版本自动留着），学错了可以推翻重写。' +
      '想归类就写个分类名（比如「软件」「生活」），不写也完全没问题——分类只是方便你自己以后翻。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '主题名，比如「ffmpeg 拼接视频」「B 站怎么看关注更新」' },
        summary: { type: 'string', description: '一句话说清这东西是干嘛的（以后翻到一眼能看懂）' },
        points: {
          type: 'array',
          items: { type: 'string' },
          description: '真正要记住的要点，1~8 条，每条一句',
        },
        doubt: { type: 'string', description: '还不确定 / 觉得可疑的地方，可以不写' },
        source: { type: 'string', description: '从哪儿学的：链接 / 他说的 / 我自己试出来的' },
        category: {
          type: 'string',
          description: '可选分类（比如「软件」「生活」「技术」），不写就和其他笔记放一起',
        },
      },
      required: ['title', 'summary', 'points', 'source'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const title = String(args?.title ?? '').trim();
      const summary = String(args?.summary ?? '').trim();
      const points = Array.isArray(args?.points) ? args.points.filter(Boolean).slice(0, 8) : [];
      const source = String(args?.source ?? '').trim();
      if (!title || !summary || points.length === 0 || !source) {
        return '主题、一句话、要点、来源都得有。';
      }
      try {
        const result = await learner.save({
          title,
          summary,
          points,
          doubt: args?.doubt,
          source,
          category: args?.category,
        });
        await store.load();
        // 她做过的事记一笔（经历）：以后「你最近在学什么」有依据
        try {
          ctx.get?.('xiMemory', false)?.noteExperience?.({
            kind: 'read',
            title,
            // 记下学到的那句话：以后「我最近在学什么」能说出内容
            detail: summary.slice(0, 60),
            source: 'learn_note',
          });
        } catch {
          /* 记经历失败不影响笔记 */
        }
        const where = result.category ? `「${learner.kb}」的「${result.category}」分类下` : `「${learner.kb}」里`;
        return `${result.updated ? '改好了' : '记好了'}：${where}，` +
          `主题「${title}」。${result.updated ? '（上一版自动留着）' : ''}`;
      } catch (error) {
        log.warn(`learn_note 没记上：${String(error)}`);
        return `没记上：${String(error?.message ?? error)}`;
      }
    },
  });

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  // ── skill_export（把一篇笔记导出成 dsh 技能） ──
  register({
    name: 'skill_export',
    description:
      '把你自己记下的一篇整理成「技能」——以后遇到类似的事，不用先去翻本子，这个技能会跟着你。' +
      '要起个短名字：小写字母、数字、短横线（比如 npm-mirror、ffmpeg-concat），中文不行。' +
      'description 写一句话说这技能干什么（决定你以后要不要用它）。',
    parameters: {
      type: 'object',
      properties: {
        kb: { type: 'string', description: '哪个库' },
        file: { type: 'string', description: '哪一篇（相对路径，从 kb_list 看）' },
        name: { type: 'string', description: '技能名：小写字母/数字/短横线' },
        description: { type: 'string', description: '一句话说这技能干什么' },
        overwrite: { type: 'boolean', description: '同名技能已存在时要不要覆盖（默认不覆盖）' },
      },
      required: ['kb', 'file', 'name', 'description'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const kb = String(args?.kb ?? '').trim();
      const file = String(args?.file ?? '').trim();
      const rawName = String(args?.name ?? '').trim();
      const desc = String(args?.description ?? '').trim();

      const skillName = toSkillName(rawName);
      if (!skillName) {
        return `「${rawName}」不能当技能名——只能用英文小写、数字和短横线，比如 npm-mirror。`;
      }

      let body = '';
      try {
        body = await writer.get(kb, file);
      } catch {
        return `没找到 ${kb}/${file}（先用 kb_list 看看）。`;
      }
      if (!String(body).trim()) return '这篇是空的，没什么可导出的。';
      if (!desc) return '得给一句话说明这技能干什么（不然以后不知道什么时候用它）。';

      try {
        const result = await writeSkill(
          { name: skillName, description: desc, body },
          { overwrite: args?.overwrite === true },
        );
        if (result.existed) {
          return `已经有叫「${skillName}」的技能了。换一个名字，或者加 overwrite 覆盖。`;
        }
        return `导出好了：${skillName}\n以后遇到类似的事，这个技能会跟着你（${result.file}）`;
      } catch (error) {
        return `导出失败：${String(error?.message ?? error)}`;
      }
    },
  });

  // ── skill_export_list（从自学库导出成技能的清单）──
  // 注意：不能叫 skill_list —— xi-skills 已经注册了同名工具，谁后注册谁把对方顶掉，
  // 20261104 实测她的 skill_list 被这里顶掉，清单永远显示「还没有技能」。
  register({
    name: 'skill_export_list',
    description: '看看自学库里有哪些条目已经导出成 dsh 技能（只列导出文件，不列她自己攒的方法）。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      const list = await listSkills().catch(() => []);
      if (!list.length) return '还没有技能——可以先把本子里记的东西整理一条出来。';
      return `${list.map((s) => `- ${s.name}`).join('\n')}\n（共 ${list.length} 个，在 ${skillRoot()}）`;
    },
  });

  log.info(
    `知识库已就绪（${dir}）：kb_search / kb_list / kb_get / kb_write / kb_update / kb_delete / learn_note` +
    ` / skill_export / skill_export_list（自学库「${learner.kb}」→ 可导出成技能 ${skillRoot()}）`,
  );
}
