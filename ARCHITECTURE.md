# 汐的架构说明（20261125 重写）

> 这份描述的是**现在**的形态：她跑在 DeepSeek Harness（dsh）宿主上，仓库里只有她的插件。
> 旧栈（`src/`，自研 bot 进程 + langchain 那套）已于 20261118 删除，源码压在 `data/backups/oldstack-src-20261118.zip`；本文不再描述它。
> 事实以代码为准；本文与代码冲突时改本文。

---

## 1. 一句话

**dsh 宿主负责跑 agent、拼提示词、管会话、提供基础工具；`xi-plugins/` 负责她是「汐」——人格、记忆、情绪、QQ 收发、游戏、画图、手机、电脑这些域。**

---

## 2. 运行形态

```
DeepSeek Harness（桌面版，Electron）
 └─ 宿主组件（profile: ~/.dsh/profiles/desktop）
     ├─ dsh-base             基础服务（agent、会话、工具运行时、沙盒、权限）
     ├─ dsh-web-app          界面与 Web 服务（GUI 端口每次启动不同）
     ├─ xi-bundle            她的插件整包（profile 层挂载，见 4）
     ├─ xi-config-ui         「汐设置」面板
     └─ dsh-video-storyboard 视频抽帧
          │
          └─ Agent（preset = xi）   ← 她
              ├─ 人格段：xi-persona-prompt（preset 作用域）
              ├─ 工具：宿主自带 + 各 xi 插件注册
              └─ 会话：QQ 私聊一条、界面里一条
```

| 概念 | 说明 |
|---|---|
| **profile** | 宿主的工作配置目录 `~/.dsh/profiles/desktop/`：`package.json`（bundles + 依赖）、`cordis.patch.yml`（patch 层）、`node_modules`（`xi-*` 是 junction 指回仓库） |
| **bundle（组合包）** | 一组插件行的集合，profile 里用 `dsh.profile.bundles` 引用；`xi-bundle` 就是她的整包 |
| **preset** | agent 的「配方」：插件列表 + 工具列表。她的是 `xi`（由 `xi-preset` 在运行时注册；未指定 default 时新 agent 会用宿主的 `standard`） |
| **作用域** | 同一条服务的注册分「全局（profile）」和「agent/preset」两层；**全局的段所有 agent 都吃**，preset 里的只管那个 preset 的 agent（详见 6） |

**跟换机 / 重装有关的三件事（顺序别反）：**

- `node xi-plugins/tools/link-repo-deps.mjs`：仓库里的 `xi-*` 互相依赖补齐（**必须第一步**，setup 里的 `pnpm install` 要用到仓库内依赖）。
- `node dsh/setup.mjs`：还原 profile（生成 package.json、拷 patch、pnpm install、重建 junction），并把旧的 patch 文件自动备份。**还会顺带把 `xi-bundle/profiles/xi.cordis.patch.yml` 部署成 `~/.dsh/profiles/xi/cordis.patch.yml`（`[2b/4]`）**。**跑之前先看 `README.md` §2 的警告：活 profile 与仓库 patch 源已分叉，直接跑会用仓库源盖掉本机追加段（模型路由、permission、session-query-sqlite、QQ 会话 id 等）。**
- `node xi-plugins/tools/link-profile.mjs --check`：检查 44 个包的 junction 是否齐（20261126 实测 44/44 全就位；收尾核对）。

---

## 3. 仓库结构

```
robot/
├─ AGENTS.md              所有 agent 的元约定（先读它）
├─ AGENCY.md              能动性元约定（她为什么是「人」不是「客服」）
├─ hasFoundation.ts       基建判定（当前 true）
├─ README.md              基建 / 安装 / 验证 / 常见问题
├─ ARCHITECTURE.md        本文件
├─ dsh/                   profile 同步与 patch 源（setup.mjs / cordis.patch.yml）
├─ xi-plugins/            她的代码：47 个 xi-* 包 + tools/ + types/
├─ data/                  运行数据（真实档，测试不许碰，见 AGENTS 第 9 章）
├─ scripts/               运维与自检；旧栈自检已于 20261125 清走（71 个文件在 `data/trash/scripts-旧栈-20261125/`），现有 19 个 `.ts`，除旧栈残留 `scripts/self-check.ts`（4 处 `../src`）外已不引用 `../src`
├─ electron-live2d/       桌宠小窗（Electron）
├─ stardew-mod/           星露谷桥 mod
├─ dsh-bridge/            dsh 侧桥接
├─ md/                    文档（见下）
└─ docs/                  外部接口资料（如 snowluma-api）
```

**md/ 的现状（20261125 清理后）：** 现已清空（0 条目），下面这些路径是**待重建的约定**；`md/features/` 尚未重建，功能现状暂以代码 + 本文件为准。详见 `AGENTS.md` 第 5 章。要点：`md/features/` 是功能现状区（重建后要跟着代码改）；`md/undoMd → md/reports → md/archive` 是文档流转；迁移期记录已整体移出（`data/trash/md-20261125-旧档/`）。

---

## 4. profile 层挂了什么（`xi-bundle/cordis.patch.yml`）

profile 层的插件是**全局**的：它们的工具、提示段、服务对所有 agent 可见。目前挂了 **41 行**（`selfcheck.mjs [4]` 实测），可粗分为：

| 组 | 插件 | 为什么要全局 |
|---|---|---|
| 地基 | `xi-core`、`xi-preset`、`xi-live2d` | 配置根、数据路径、日志、preset 注册、桌宠推送，都是宿主级服务（`xi-config-ui` 单列为 profile 的独立 bundle，见 §2 图） |
| 接入 | `xi-onebot`、`xi-dialog`、`xi-bridge`、`xi-handoff` | QQ 收发、对话主流程、两条会话之间的近况桥、会话滚动 |
| NPC 同伴 | `xi-numen` | 连 Numen 模组的 MCP 端点（`127.0.0.1:8766/mcp`），注册 `numen_tools` / `numen_call`；令牌从 `.env` 的 `NUMEN_MCP_TOKEN` 读，没令牌整行不挂（20261125 加；20261126 补齐 bundle 依赖 / setup 清单 / 面板分组） |
| 记忆与人格 | `xi-memory`、`xi-context`、`xi-persona`、`xi-tools-memory`、`xi-journal`、`xi-knowledge`、`xi-presence`、`xi-capabilities` | 读通路与每轮注入 |
| 生活 | `xi-own-time`、`xi-play`、`xi-todo`、`xi-money`、`xi-preferences`、`xi-backup`、`xi-cost`、`xi-observe`、`xi-insight` | 她自己的时间、账本、喜好、备份、计量、错误留痕 |
| 能力域 | `xi-phone`、`xi-pc`、`xi-video`、`xi-image`、`xi-stickers`、`xi-voice`、`xi-music`、`xi-websearch`、`xi-doc`、`xi-files`、`xi-skills`、`xi-steam` | 手机、电脑、视频、画图、表情包、语音、音乐、联网、文档、删除、技能、Steam |
| 游戏 | `xi-mc`、`xi-stardew`、`xi-spire`、`xi-play-loop` | 三个游戏 + 连玩引导 |

> **`xi-proactive` 不在表里**：它已从组合包摘掉，不注册、不跑，代码只留作对照（`selfcheck.mjs` 也列进 `RETIRED`）。`xi-play-stop` 同理，patch 里只有 `xi-play-loop`。

> **注意**：`xi-persona-prompt` **不在**这个 profile 列表里（20261125 撤掉了）——它只在 `xi-preset` 的插件列表里，所以人格段只作用于用 `xi` preset 的 agent。原因见 6。

`xi-preset/index.js` 里的 preset 插件列表（她的 agent 实际带的东西）：人格段、记忆工具、日记、知识库、在场、能力时间线、文件的读写改查、找文件、跑命令、派活（subagent / workflow / 叫停）、后台任务、跨轮目标、技能、交付文件、计划模式。**另有条件挂载的 `mcp-numen`（`@deepseek-ai/dsh-mcp-client`，有 `NUMEN_MCP_TOKEN` 才挂，见 `xi-preset/index.js` 尾段）；它和 `xi-numen` 插件共用同一个端点，两条路由现在并存。**

---

## 5. 一条 QQ 消息怎么走

```
他在 QQ 发一句
  → xi-onebot        收消息（OneBot v11，断线重连、去重）
  → xi-dialog        进对话主流程：判断是不是找他、是不是群里（群已禁用）、准备上下文
      ├─ xi-memory       取原话 / 长期记忆 / 惦记
      ├─ xi-context      把「想起来的」作为运行时上下文注入这一轮
      ├─ xi-bridge       补一眼另一条会话（QQ ↔ 界面）最近的几句
      ├─ xi-persona      心情 / 情绪作为上下文注入
      └─ systemPrompt    组装：人格段 + 工具 schema + 各插件段
  → 宿主 llm 调用（**以 profile patch 为准**：本机活档是 `provider: baidu` / `deepseek-v4.1-flash-1017`；**仓库 `dsh/cordis.patch.yml` 里写的是 `deepseek-account` / `deepseek-flash`，两者已分叉**，见 `README.md` §2 注）
  → 模型可能调工具（游戏 / 画图 / 手机 / 文件 / 搜索 / 记忆 / 派活…）
  → 回复分段 → xi-onebot 发回 QQ
      └─ xi-cost         按会话增量记 token
      └─ xi-observe      失败的、要跟他说的，落到错误留痕并旁听
```

**两条会话**：QQ 私聊一条（`xi-dialog.privateSessionId`）、界面里一条；`xi-bridge` 让两边「不断片」。

---

## 6. 提示词是怎么拼出来的（最容易踩的地方）

`dsh-system-prompt` 收到的是**有序的段（section）+ 运行时上下文（context）+ 工具 schema**。

| 来源 | 作用域 | 例子 |
|---|---|---|
| 宿主的 harness 身份（`You are an AI agent powered by DeepSeek Harness…`） | 全局 | 开头那句英文 |
| `xi-persona-prompt`（`persona.md`） | **preset（xi）** | 【我的底色】【我的样子】… |
| 各插件注册的 `systemPrompt.context` | 全局（因为它们挂在 profile） | 【在杀戮尖塔里】【我的手机】【画图能力】 |
| 宿主与插件注册的变量 / runtime context | 全局 | 【现在】【当前心情】 |

**两条硬规矩（20261125 定）：**

1. **人格只在 `persona.md` 一份**，只剩 preset 那份在注册；`profile` 层那份已撤。若哪天发现子 agent 又变成「汐」，先查 profile 层有没有人把 `xi-persona-prompt` 挂回去。
2. **只属于她的运行时段，要判作用域才给**：`xi-plugins/xi-shared/mine.js` 的 `isMineAgent(context)` 按 `context.agent.session.id` 判（`xi-` / `session-` / `private:` 开头算她的；子 agent 的 session 是 uuid）。各插件用 `minePromptContext(ctx, options)` 包一层，不是她的会话就返回空串，段会被组装丢掉。

**子智能体**：`tool-subagent` 配 `agentPreset: 'standard'` —— 派出去的子 agent 用宿主默认模板，只带工具和任务，不带她的人格与运行时段（`subagent_fork` 例外：fork 继承父上下文）。

---

## 7. 数据在哪

| 类别 | 位置 |
|---|---|
| 对话原话 / 长期记忆 | Mongo `qq_bot.messages`、`qq_bot.memories`（连接参数在 `xi-memory` 的 Config） |
| 日记 / 经历 | `data/journal/journal-YYYY-MM.jsonl`、`data/experience/YYYY-MM.jsonl`（append-only） |
| 心情 / 情绪 | `data/persona/mood.json`、`data/persona/mood-log/` |
| 自学库 / 知识库 | `data/knowledge/`（Minecraft / 杀戮尖塔 / 自学） |
| 待办 / 账本 / 喜好 / 能力 / 表情包 / 技能 | `data/todo`、`data/money`、`data/preferences`、`data/capabilities`、`data/stickers`、`data/skills` |
| 图片任务 | `data/images/` + Mongo `qq_bot.image_jobs` |
| 备份 | `data/backups/`（她自己的备份在 `xi-backup`，每天固定钟点跑） |
| 回收站 | `data/trash/`（`file_delete` 软删进来的东西） |
| 会话档 | `~/.dsh/sessions/<workspace 指纹>/<sessionId>/session.v4.jsonl.zstd` |
| 桌面 / 手机 / 游戏的过程文件 | `data/pc`、`data/phone`、`data/minecraft`、`data/spire`、`data/stardew` … |

**这些是生产数据**：测试只能用 `data/tmp/` 或假库（AGENTS 第 9 章）。

---

## 8. 工具从哪来

1. **宿主自带**：读写改查文件、找文件、跑命令（pwsh / bash）、网页搜索（**宿主 `web_*` 走本机 38090 代理（`scripts/websearch/server.ts`）**；她自己的 `xi_web_*` 在插件进程内、不占端口）、后台任务、派活、计划模式、交付文件等。
2. **插件注册**：每个 `xi-*` 包在自己的 `apply()` 里注册工具（`mc_*` / `sts_*` / `stv_*` / `phone_*` / `pc_*` / `image_*` / `money_*` / `diary_*` / `sticker_*` / `kb_*` / `numen_tools` / `numen_call` …）。工具名对外是契约，别改。
3. **preset 过滤**：agent 能看到哪些工具，最终由「宿主全局 + 所属 preset 的插件列表」决定；`toolFilter` 之类的迁移期字段已废。

---

## 9. 配置怎么来

| 层 | 位置 | 谁能改 |
|---|---|---|
| 插件配置 | 每个包 `index.js` 的 `Config`（Schemastery）+ 「汐设置」面板 | 面板改的值是运行时真源 |
| profile patch | `~/.dsh/profiles/desktop/cordis.patch.yml`（源在仓库 `dsh/cordis.patch.yml`，`setup.mjs` 会覆盖本机那份） | 改仓库那份再跑 setup，或直接改本机（会被下次 setup 覆盖）。**注意：活档与仓库源已分叉，往仓库源回写前先比对两份（见 `README.md` §2 注），别让 setup 当回退按钮** |
| 环境变量 | 仓库 `.env` | 键名与旧 `.env` 保持一致；敏感值只写占位 |

---

## 10. 已知缺口（别装作没有）

| 缺口 | 事实 |
|---|---|
| 旧自检脚本已清走 | `scripts/` 现有 19 个 `.ts`，全库 `../src/` 引用只剩 `scripts/self-check.ts` 的 4 处（旧栈残留）；旧的 71 个文件（68 `.ts` + 3 `.js`）在 `data/trash/scripts-旧栈-20261125/`，`package.json` 里旧栈那批 `<域>:check` 已一个不剩（现存的 `pet:check` / `reboot:check` 是现行自检）。**真正还在的旧栈残留是** `scripts/start.js`、`scripts/self-check.ts`（仍引用 `dist/index.js`）与 `dist/spire/bridge.js`（无引用） |
| `md/features/` 尚未重建 | `md/` 现为空；功能现状暂以代码 + 本文件为准 |
| 活 profile 与仓库 patch 分叉 | 活档 `~/.dsh/profiles/desktop/cordis.patch.yml`（4,879 B）比仓库 `dsh/cordis.patch.yml`（1,171 B）多出本机追加段；直接跑 `setup.mjs` 会回退（见 `README.md` §2 注） |
| 视频域 | `xi-video` 目前只做权限门，抽帧 / 理解靠宿主的 video 工具 |
| 群聊 | 整块禁用（`GROUP_ENABLED=false`），代码在、改一行能回 |
| 语音 | **两条路都通了**（20261126）：收 = 本地 faster-whisper（`data/models/faster-whisper-large-v3`，三个路径必须在 `.env` 里写**绝对**路径，相对路径会被解析到仓库的上一级）；发 = CosyVoice3 常驻服务跑在 **WSL（Ubuntu-24.04）** 里，`http://localhost:9882/tts`，音色 cute / gentle。`[语音]` 标记的处理在 **`xi-onebot` 的私聊发送口**（不是 xi-dialog：她走 dsh 会话说话时不经过那条路）。合成走 `node:http` 不用 `fetch`——宿主进程里 fetch 对本地服务一律 `fetch failed` |

> **20261126 闭环的一条（留作教训）**：新插件 `xi-numen` 上线时曾在四处清单里缺席——`xi-bundle/package.json` 依赖、`dsh/setup.mjs` 清单、`xi-config-ui` 面板分组（`xi-shared` 也漏了 setup / 面板两处），`selfcheck` 当时 exit 1。当天已全部补齐，现在 `selfcheck` 全绿（bundle 依赖 43 个 / setup 清单 47 个 / 面板分组 43 个）。**加新插件要一次把这四处补全**，`selfcheck` 就是抓这个的。

---

## 11. 改完怎么生效

**改插件代码 / preset / profile → 宿主必须重启才生效。** 会话里可用 `dsh_restart`（它会先写断点再自己接着做，重启期间她不在线 20~40 秒）。

验证顺序建议：

1. `node --check <文件>`（语法）
2. 该包自己的 `--selftest` / 离线自检
3. `node xi-plugins/tools/selfcheck.mjs`（20261126 实跑全绿；它曾因清单漏项 exit 1，见 §10——**跑完看输出**，❌ 清零才算通过）
4. 重启 → 真派一活 / 真看提示词 → 看结果，不靠猜