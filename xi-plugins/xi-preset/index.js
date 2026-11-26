// @ts-check
/**
 * xi-preset —— 在运行时注册「汐」这个 agent preset。
 *
 * 为什么不用 YAML 写 preset：实测把 `@deepseek-ai/dsh-agent-preset` 条目写进 profile patch 后，
 * `--dump-config` 里能看到它，但运行时 `agentPresets.resolve('xi')` 仍报 `Unknown agent preset`。
 * 而注册表自己暴露了 `register(definition)`（`dsh-agent-preset-registry` 源码），
 * 从插件里调它 = 直接注册进我们拿到的那个 registry 实例，不存在层/作用域错位的问题。
 *
 * definition 形状（源码 `activate()` 里用到）：`{ id, plugins: [...] }`，plugins 是插件行列表。
 */
import z from '@deepseek-ai/schemastery';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');

/**
 * 从仓库 `.env` 里读一个键。
 *
 * 为什么自己读：dsh 宿主进程不一定把 `.env` 加载进 `process.env`，而 MCP 令牌这种东西
 * 不适合写进代码。读不到就返回空串，调用方据此决定「不挂这个插件」。
 */
function envFromRepo(key) {
  if (process.env[key]) return process.env[key];
  try {
    const text = fs.readFileSync(path.join(REPO, '.env'), 'utf8');
    const line = text.split(/\r?\n/).find((l) => l.trim().startsWith(`${key}=`));
    return line ? line.slice(line.indexOf('=') + 1).trim() : '';
  } catch {
    return '';
  }
}

export const name = 'xi-preset';

/** 配置 schema：dsh UI 插件配置表单 */
export const Config = z.object({
  id: z.string().default('xi').description('agent preset id'),
  displayName: z.string().default('汐').description('在 UI 里显示的名字'),
});

export const inject = ['agentPresets'];

export function apply(ctx, config) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-preset] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-preset] ${t}`),
  };

  const presetId = String(config?.id ?? 'xi');
  const personaConfig = config?.persona ?? { botName: '大肥鱼', ownerName: '橘子' };

  /*
   * 20261125：我的世界那只「同伴」的大脑。
   *
   * 言出法随（Numen）模组在游戏里开一个 MCP 端点（默认 127.0.0.1:8766/mcp），连上之后
   * 她就成了同伴的大脑——模组自带的 AI 让位，工具是 mcp__numen__*：`lua` 写程序一次干几十步、
   * `say` 在游戏里说话、`get_events` 收橘子在游戏里说的话。
   *
   * **必须挂在 preset 里，不能挂 profile 层**：MCP 客户端挂在 profile（host 作用域）时
   * 不会给任何 agent 加工具（20261125 实测：工具清单里一个都没有）；挂进 preset 才跟着 agent 走。
   *
   * 令牌放在仓库 `.env` 的 `NUMEN_MCP_TOKEN`；没有令牌就不挂这一行（游戏没装/没开也不报错，
   * 连不上只是工具空着，不影响她）。
   */
  const numenToken = envFromRepo('NUMEN_MCP_TOKEN');
  const numenUrl = envFromRepo('NUMEN_MCP_URL') || 'http://127.0.0.1:8766/mcp';

  const definition = {
    id: presetId,
    name: String(config?.displayName ?? '汐'),
    order: Number(config?.order ?? 0),
    plugins: [
      {
        id: 'xi-persona-prompt',
        name: 'xi-persona-prompt',
        config: personaConfig,
      },
      {
        id: 'xi-tools-memory',
        name: 'xi-tools-memory',
        config: {},
      },
      {
        // 她自己的本子：空闲/聊天时想写就写
        id: 'xi-journal',
        name: 'xi-journal',
        config: {},
      },
      {
        // 手边资料 + 她自己的自学笔记（可分类）
        id: 'xi-knowledge',
        name: 'xi-knowledge',
        config: {},
      },
      {
        // 在场感：她想看的时候，看一眼橘子最近在忙什么
        id: 'xi-presence',
        name: 'xi-presence',
        config: {},
      },
      {
        // 她会什么：能力时间线（说人话，不是工具名）
        id: 'xi-capabilities',
        name: 'xi-capabilities',
        config: {},
      },
      {
        /*
         * 文件：读（查）/ 写（增）/ 改 —— 宿主自带的三个工具。
         * 沙箱按会话工作区圈范围（她的 cwd = 仓库根），所以能碰的是仓库里的东西。
         * 20261110 橘子定：「只把增删改查文件的能力打开」。
         */
        id: 'tool-fs',
        name: '@deepseek-ai/dsh-tool-fs',
      },
      {
        // 找文件 / 搜内容（glob、grep）
        id: 'tool-fs-search',
        name: '@deepseek-ai/dsh-tool-fs-search',
        config: {
          // 必填、插件没给回退值：缺了会让整个 preset 校验不过，新会话直接建不出来（20261110 撞过）。
          // false = 超上限时保留按修改时间排序的前部——她找的多半是「最近动过的那几个」。
          sampleOverCapGlobResults: false,
        },
      },
      {
        /*
         * 跑命令（pwsh）：git 提交推送、跑测试、装依赖都要它。
         * 挂进来 = 她在这台机器上有命令权，不只是「能提交」——git 只是它最常用的一件。
         * 配置全走宿主默认（后台运行、超时转后台都开着）。
         */
        id: 'tool-pwsh',
        name: '@deepseek-ai/dsh-tool-pwsh',
      },
      {
        /*
         * 派活 + 并行工作流，整体挂在一个隔离组里（照宿主 standard preset 的 delegation 组）。
         * 这组要的是 `workflowEngine`，它是「必须隔离」的服务：散挂在 preset 顶层时
         * 组内没人提供、父级又被 isolate 遮住 → 工具永远卡在「waiting for workflowEngine」，
         * 会话 resume 直接失败（20261111 踩）。
         * `workflow-ptc` 才是 engine 的实现（PtcWorkflowEngine），少了它这组里没人提供 engine，
         * 所以必须一起挂、且要在 tool-workflow 之前。
         */
        id: 'delegation',
        name: 'cordis:group',
        group: true,
        isolate: {
          workflowEngine: true,
        },
        config: [
          {
            // 派活：把一块活交给子 agent（各自独立上下文，结果回到她手上）
            id: 'tool-subagent',
            name: '@deepseek-ai/dsh-tool-subagent',
            config: {
              // provider 必填（.required()），对应下面 spawn/fork 两个进程内 provider 的名字
              provider: 'spawn',
              /*
               * 子 agent 用宿主默认的 `standard` preset，不套「汐」的人格。
               * 20261125 橘子定：「子智能体就不用汐的模板了，就默认模板就行」——
               * 子 agent 是干活的手，不需要长着她的脸、脾气、记忆和情绪那一套；
               * 套上反而多花一大段 token，也容易让它演起人来、不老实干活。
               * （原来这里写的是 'xi'，注释还写着「派出去的还是她自己」——那是旧想法。）
               */
              agentPreset: 'standard',
              maxDepth: 'provider-managed',
            },
          },
          {
            /*
             * 派活之后要能管：列出来（list_agents）、催一句（send_message / wait_agent）、叫停（interrupt_agent）。
             *
             * 20261117 修：原来这里还多挂了一行 `tool-subagent-list-agents`，名字写
             * `@deepseek-ai/dsh-tool-subagent-control/list-agents`（0.2.1 时它是这个包的子路径导出）。
             * 桌面端更到 **0.2.2-rc.3** 之后，那个子路径**没了**——包的 `exports` 只剩 `.` / `./src/*` /
             * `./locale/*`，而 `list_agents` 已经由本包主入口一起注册（`lib/index.js` 里
             * `registerListAgents` + `registerWaitAgent` + send_message + interrupt_agent 都在 apply 里）。
             * 于是那行永远「never started」，整份 preset 校验不过：
             * `新建会话失败: agent-preset/invalid: tool-subagent-list-agents … never started`。
             * 删掉它，四个工具一个不少。
             */
            id: 'tool-subagent-control',
            name: '@deepseek-ai/dsh-tool-subagent-control',
          },
          {
            // 继承当前对话的子 agent（接着她自己的上下文干活）
            id: 'tool-subagent-fork',
            name: '@deepseek-ai/dsh-tool-subagent',
            config: {
              // 同一个包的第二份实例：不给 toolName 会和上面那份撞名（默认都是 subagent）
              toolName: 'subagent_fork',
              provider: 'fork',
              // 不配 agentPreset：fork 本来就继承父上下文（还是同一个「汐」），
              // 宿主会以「provider "fork" does not support independent agent preset selection」拒绝加载
              // → 整份 preset 建不出来、会话 resume 失败（20261111 踩）
              maxDepth: 'provider-managed',
            },
          },
          {
            // 工作流引擎本体：PtcWorkflowEngine，提供 workflowEngine 服务（这组里唯一提供者）
            id: 'workflow-ptc',
            name: '@deepseek-ai/dsh-workflow-ptc',
            config: {
              // 子 agent 用哪个 provider，宿主默认就是 spawn
              provider: 'spawn',
            },
          },
          {
            // 并行工作流：一件事拆成很多份，脚本里编排、自动收齐
            id: 'tool-workflow',
            name: '@deepseek-ai/dsh-tool-workflow',
          },
        ],
      },
      {
        // 后台长任务：起一个跑着、回头取输出、能叫停
        id: 'tool-jobs',
        name: '@deepseek-ai/dsh-tool-jobs',
        config: {
          // 必填（唯一没有 default 的一项）；给 3 = 连着被叫醒 3 次还没收尾就别再自动叫了
          maxConsecutiveWakes: 3,
        },
      },
      {
        // 跨轮目标：一件事做好几轮也不必她每次重建上下文
        id: 'tool-goal',
        name: '@deepseek-ai/dsh-tool-goal',
      },
      {
        // 加载技能：遇到「这件事该怎么做」就把对应技能整篇读进来
        id: 'tool-skill',
        name: '@deepseek-ai/dsh-tool-skill',
      },
      {
        // 交付文件：做好的文档 / 表格 / 幻灯单独交给他，而不是只在聊天里贴
        id: 'tool-present',
        name: '@deepseek-ai/dsh-tool-present',
      },
      {
        /*
         * 计划模式：大改之前先把方案摊出来，他点头再动手。
         * 20261111 这条踩了两个坑：
         * ① plan-mode 的 `section` 必填且无默认值 —— 缺了 / 空串都会在插件加载时抛异常，
         *    整份 preset 建不出来（会话 resume 直接失败）；
         * ② 它提供 `planMode` 这个「要求隔离」的服务，直接挂在 preset 顶层会被
         *    agent-preset 的 leakedServices 拦下：「Preset services require isolate realms: planMode」。
         * 所以照宿主 standard preset 的写法：包一层 cordis:group + isolate，真正的行放进 config 数组。
         */
        id: 'planning',
        name: 'cordis:group',
        group: true,
        isolate: {
          planMode: true,
        },
        config: [
          {
            id: 'plan-mode',
            name: '@deepseek-ai/dsh-plan-mode',
            config: {
              // 文案照搬宿主 standard preset 原文，行为与宿主一致。
              section: `You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user's conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.

Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.

The tool catalog stays the same across modes for request-cache stability. These plan-mode rules override any later tool description or guidance that suggests using mutation tools; those tools remain listed to keep the tool catalog unchanged. Do not use todo_write to track this planning phase: it tracks implementation after an approved plan, while the plan itself belongs in exit_plan_mode.

Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.

Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough that another engineer can implement it without making design decisions.

When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again. If the review channel is unavailable or aborted, stay in plan mode and ask the user to switch modes manually; do not proceed with implementation.`,
            },
          },
        ],
      },
      ...(numenToken
        ? [
            {
              // 我的世界那只「同伴」的大脑（见上面 numenToken 那段注释）。没令牌就整行不挂。
              id: 'mcp-numen',
              name: '@deepseek-ai/dsh-mcp-client',
              config: {
                serverName: 'numen',
                transport: 'streamable-http',
                url: numenUrl,
                headers: { Authorization: `Bearer ${numenToken}` },
                // 一段 lua 程序可能跑好几分钟（挖矿、寻路、盖房子），别按 60 秒掐
                toolCallTimeoutMs: 300000,
              },
            },
          ]
        : []),
    ],
  };

  let unregister = null;

  ctx.agentPresets
    .register(definition)
    .then((dispose) => {
      unregister = dispose;
      log.info(`preset「${presetId}」已注册（人格插件已挂进去）`);
    })
    .catch((error) => {
      log.warn(`preset「${presetId}」注册失败：${String(error)}`);
    });

  ctx.on?.('dispose', () => {
    try {
      if (typeof unregister === 'function') unregister();
    } catch {
      /* 忽略 */
    }
  });
}
