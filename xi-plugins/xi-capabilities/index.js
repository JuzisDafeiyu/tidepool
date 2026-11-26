// @ts-check
/**
 * xi-capabilities —— 她会什么（能力时间线）。
 *
 * 照旧栈 src/capabilities/：
 *   - 她感知的粒度是「会干什么事」，不是「装了哪个工具」；
 *   - 只有真新出现一类能力，才值得她知道；
 *   - **刻意不提供定时 / 配额接口：能力可以加，任务不能加**。
 *
 * 与旧栈的差别：工具名换成 dsh 自带的 tool-* + 我们 xi-* 的工具名（旧栈那 161 个名字在这里不存在）。
 *
 * 这一版只做「上线时间线 + 查询」，不接 `used`（需要工具调用事件，下一步再接）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityStore } from './lib/store.js';
import { listAbilities, abilityOf } from './lib/ability-map.js';

import z from '@deepseek-ai/schemastery';

export const name = 'xi-capabilities';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('能力时间线总开关（关了就不记也不提供查询）'),
});

export const inject = ['tools', 'xiCore'];

/** 模块名 → 分组顺序（注入 / 展示时按这个排） */
const MODULE_ORDER = ['文件', '命令', '联网', '任务', '记忆', '记录', '在场', '钱', '喜好', '其他'];

export function apply(ctx, config) {
  const enabled = config?.enabled !== false;
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-capabilities] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-capabilities] ${t}`),
  };

  if (!enabled) {
    log.info('能力时间线已关闭');
    return;
  }

  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const store = new CapabilityStore({
    file: path.join(dataRoot, 'capabilities', 'timeline.jsonl'),
    logger: log,
  });

  /** 启动时同步一次：只记新增 / 下线，不刷时间线 */
  void store
    .sync(listAbilities())
    .then(({ added, removed }) => {
      if (added.length) log.info(`新能力上线：${added.join('、')}`);
      if (removed.length) log.info(`能力下线：${removed.join('、')}`);
      if (!added.length && !removed.length) log.info('能力无变化');
    })
    .catch((error) => log.warn(`能力同步失败：${String(error)}`));

  const disposers = [];

  const register = (def) => {
    try {
      disposers.push(ctx.tools.register(def));
    } catch (error) {
      log.warn(`${def.name} 注册失败：${String(error)}`);
    }
  };

  // ── capability_list（她会什么） ──
  register({
    name: 'capability_list',
    description:
      '看自己现在会什么（按「会干什么事」说，不是工具名）。' +
      '被问起「你会什么 / 最近新会了什么」时用；拿不准自己能不能做某件事时也可以查。' +
      '已下线的事直说没了，不许装还会。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(_args, exec) {
      /*
       * 按「现在真的注册了哪些工具」过滤（橘子 20261106 裁决 D2）。
       *
       * 以前读能力时间线（静态全量）——mc / pc / phone 关着时她也会被告知「会玩我的世界」，
       * 说得出口但调不到。现在用宿主的 `ctx.tools.schemas(agent)` 拿当前可见工具再过滤；
       * **拿不到工具表就退回全量**（宁可多说，不能把她的能力说没了）。
       */
      let visible = null;
      try {
        const schemas = ctx.tools?.schemas?.(exec?.agent) ?? [];
        if (schemas.length > 0) visible = new Set(schemas.map((s) => String(s.name)));
      } catch {
        visible = null;
      }
      const current = listAbilities({ visible });
      if (current.length === 0) return '这会儿什么都想不起来会什么。';

      const byModule = new Map();
      for (const item of current) {
        const module = item.module ?? '其他';
        if (!byModule.has(module)) byModule.set(module, []);
        byModule.get(module).push(item.ability);
      }

      const order = (m) => {
        const i = MODULE_ORDER.indexOf(m);
        return i < 0 ? MODULE_ORDER.length : i;
      };
      const lines = [...byModule.entries()]
        .sort((a, b) => order(a[0]) - order(b[0]))
        .map(([module, list]) => `- ${module}：${list.join('、')}`);

      return `【你会的事】\n${lines.join('\n')}`;
    },
  });

  /*
   * **不要在这里 ctx.provide**（20261102 踩坑，很严重）。
   *
   * 这个插件挂在 xi preset 里，而 dsh 规定：
   *   `Preset services require isolate realms`
   * 只要 preset 里的插件 provide 了任何服务，**整个 preset 就装不起来** →
   * 表现是「发消息失败」「新建会话失败」，报
   *   `resume failed ... Preset services require isolate realms: xiCapabilities`
   *
   * 这里没有任何地方需要消费这个服务，所以直接不提供。
   * 以后真需要跨插件用时，把它挂到 bundle 级（像 xiTodo / xiPreferences 那样）。
   */

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  log.info(`能力时间线已就绪：capability_list（${listAbilities().length} 类）`);
}
