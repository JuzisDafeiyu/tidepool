// @ts-check
/**
 * xi-todo —— 她自己的 agenda（「想做的事」不是「任务」）。
 *
 * 照旧栈 `src/todo/`：
 *   - `todo_add` / `todo_list` / `todo_done` / `todo_drop`：她自己增删，做不做由她定；
 *   - `todo_done` **必须同时写一条记忆**（不然明天问「我昨天干嘛了」记忆库是空的）；
 *   - 做完一件想做很久的事 → 触发一次「win」情绪（她会开心一下）。
 *
 * 注意：这和 dsh 自带的 `tool-todo` 不是一回事——那个是 agent 干活的任务清单，
 * 这个是**她惦记着的事**，会被注入进上下文（提不提由她定）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TodoStore } from './lib/store.js';

import z from '@deepseek-ai/schemastery';

export const name = 'xi-todo';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('待办工具总开关'),
});

export const inject = ['tools', 'xiCore'];

export function apply(ctx, config) {
  const enabled = config?.enabled !== false;
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-todo] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-todo] ${t}`),
  };

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const file = path.join(dataRoot, 'todo.json');
  const store = new TodoStore({ file, logger: log });

  void store.init().catch((error) => log.warn(`待办初始化失败：${String(error)}`));

  const disposers = [];

  /**
   * 做完一条：**工具和面板走同一条路**——状态、情绪、记忆一样都不能少。
   * （面板的「勾掉」如果只改 store，那件想做的事就不算发生过，她会少一份开心、记忆里也少一笔）
   */
  const complete = async (idOrPrefix) => {
    const item = store.done(String(idOrPrefix ?? ''));
    if (!item) return null;
    log.info(`待办完成：${item.title}`);

    // 想做很久的事做完了，是会开心的（旧栈 19.5：待办完成也是情绪触发点）
    try {
      const persona = ctx.get?.('xiPersona', false);
      if (persona?.emitEmotion) {
        persona.emitEmotion({ kind: 'win', detail: `做完一件想做的事：${item.title}` });
      }
    } catch {
      /* 心情没接上就不触发，不影响完成 */
    }

    // 双写记忆：只改状态不写记忆的话，明天问「我昨天干嘛了」记忆库是空的
    try {
      const mem = ctx.get?.('xiMemory', false);
      if (mem?.saveMemory) {
        await mem.saveMemory({
          key: `todo-${item.id.slice(0, 8)}`,
          content: `完成了一件想做的事：${item.title}${item.detail ? `（${item.detail}）` : ''}`,
          type: 'event',
          importance: 3,
        });
      }
    } catch (error) {
      log.warn(`待办完成写记忆失败：${String(error)}`);
    }

    return item;
  };

  /** 不想做了：软删（保留 1 天可恢复，prune 之后才真的没） */
  const discard = (idOrPrefix) => {
    const item = store.drop(String(idOrPrefix ?? ''));
    if (item) log.info(`待办删除：${item.title}`);
    return item;
  };

  const register = (def) => {
    if (!enabled) return; // 关了就不注册工具（她手里就没有这个能力）
    try {
      disposers.push(ctx.tools.register(def));
    } catch (error) {
      log.warn(`${def.name} 注册失败：${String(error)}`);
    }
  };

  // ── todo_add ──
  register({
    name: 'todo_add',
    description:
      '记一条待办：你「想做但还没做」的事（比如「把钻石截图发个帖子」）。' +
      '不是任务，是你自己的 agenda，做不做由你定。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '要做的事，一句话说清' },
        detail: { type: 'string', description: '关键信息（截图路径 / 想说的话 / 具体细节），可空' },
        dueAt: { type: 'string', description: '预期完成时间（ISO 字符串），可空；过期很久会提示' },
      },
      required: ['title'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const title = String(args?.title ?? '').trim();
      if (!title) return '要记什么？说一句就行。';
      const due = args?.dueAt ? Date.parse(String(args.dueAt)) : undefined;
      const item = store.add(title, args?.detail ?? '', Number.isFinite(due) ? due : undefined);
      log.info(`待办+：${item.title}`);
      return `记下了：${item.title}（编号 ${item.id.slice(0, 8)}）。想什么时候做都行，不想做也可以删掉。`;
    },
  });

  // ── todo_list ──
  register({
    name: 'todo_list',
    description: '看自己还没做的待办清单。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      const open = store.list('open');
      if (open.length === 0) return '待办是空的。';
      const lines = open.map(
        (item) => `- [${item.id.slice(0, 8)}] ${item.title}${item.detail ? `：${item.detail}` : ''}`,
      );
      return `还没做的（${open.length} 条）：\n${lines.join('\n')}`;
    },
  });

  // ── todo_done（双写记忆 + 触发开心） ──
  register({
    name: 'todo_done',
    description: '做完一条待办：标记完成并移出清单，同时记进长期记忆。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办编号（todo_list 里方括号中的前 8 位）' },
      },
      required: ['id'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const item = await complete(args?.id);
      if (!item) return `没找到这条待办（${args?.id}），可能已经做完了或者编号不对。`;
      return `做完了：${item.title}（已从待办移除，记忆里留了一笔）`;
    },
  });

  // ── todo_drop ──
  register({
    name: 'todo_drop',
    description: '不想做了：删掉一条待办（她自己的选择权）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办编号（todo_list 里方括号中的前 8 位）' },
      },
      required: ['id'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const item = discard(args?.id);
      if (!item) return `没找到这条待办（${args?.id}）。`;
      return `删掉了：${item.title}。不想做的事不用勉强。`;
    },
  });

  // 暴露给 xi-context：每轮注入「你惦记的事」（提不提由她定）
  const service = {
    store,
    renderHint: () => store.renderHint(),
    list: (status) => store.list(status),
    // 面板「勾掉 / 删掉」也走这里：和工具同一条路，情绪与记忆不会被绕过
    complete,
    discard,
  };
  try {
    ctx.provide?.('xiTodo', service);
  } catch (error) {
    log.warn(`xiTodo 服务注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  log.info(`待办已就绪（${file}）：todo_add / todo_list / todo_done / todo_drop`);
}
