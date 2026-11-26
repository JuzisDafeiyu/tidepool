# 基建设施说明（Infrastructure，20261125 重写）

> 这份说「要装什么、怎么起、怎么验、坏了先看哪里」。
> 她**跑在 dsh 宿主上**，仓库里只有插件——没有自研 bot 进程了（旧栈 `src/` 于 20261118 删除）。
> 验什么、改什么、怎么汇报，看 `AGENTS.md`；代码长什么样看 `ARCHITECTURE.md`。
> 本文的端口 / 路径只是常用值，**以 `.env` 和各插件的 `Config` 为准**。

---

## 1. 要装什么

### 1.1 必须有

| 项 | 用途 | 说明 |
|---|---|---|
| **DeepSeek Harness 桌面版** | 宿主：跑 agent、会话、工具运行时 | 装在 `D:\A大肥鱼\home\dsh`（换路径要重跑 `dsh/setup.mjs`）。宿主自带 Node，**别用系统那个老 Node** |
| **仓库** | 她的插件 + 配置源 | `d:\A大肥鱼\robot\robot`；`xi-*` 通过 junction 从 profile 指过来 |
| **MongoDB** | 对话原话、长期记忆、图片任务 | 默认 `mongodb://127.0.0.1:27017`，库名 `qq_bot`（在 `xi-memory` 的 Config 里） |
| **OneBot v11 端** | QQ 收发（`xi-onebot`） | **她作为 WS 客户端连 OneBot 协议端**（`ONEBOT_WS_URL`，本机 `ws://127.0.0.1:3001`）；连不上她收不到 QQ 消息，但界面里还能说话 |
| **模型凭据** | **模型的 provider/model 由 profile patch 决定** | 本机活档是 `provider: baidu` / `deepseek-v4.1-flash-1017`（`llm-pi-ai` 行，key 走 `BAIDU_API_KEY` 环境变量——`.env` 里**没有**这个键，别在那儿找）；**仓库 `dsh/cordis.patch.yml` 里是 `deepseek-account` / `deepseek-flash`，两者已分叉**——换机时先按 §2 注处理，别直接跑 setup |

### 1.2 按能力需要（没装就静默降级，不是崩）

| 能力 | 依赖 | 相关插件 |
|---|---|---|
| 画图 / 改图 | ComfyUI（`D:\Comfy-Desktop\ComfyUI`，默认 `127.0.0.1:8188`）+ Qwen-Image 模型 + feiyu LoRA | `xi-image` |
| 手机操控 | MuMu 模拟器 + ADB | `xi-phone` |
| 视频理解 / 刷视频 | ffmpeg、yt-dlp（GPU 加速更好） | `xi-video` + 宿主 video 工具 |
| 语音 | 收：faster-whisper（本地，模型在 `data/models/`）；发：**CosyVoice3 常驻服务跑在 WSL 里**（`http://localhost:9882`，`E:\feiyu-cosy-serve\server.py`）。`.env` 里三个 ASR 路径要写绝对路径 | `xi-voice` |
| 情绪打分（Laya） | `.venv-laya` 的 Python + 模型权重（约 647MB） | `xi-persona` |
| 桌宠小窗 | Electron（`electron-live2d`，默认监听 `127.0.0.1:38091`） | `xi-live2d` |
| 宿主联网搜索（`web_search` / `web_fetch`） | 本机搜索代理 `npm run websearch:start`（`127.0.0.1:38090`，`scripts/websearch/server.ts`） | 宿主 `dsh-web-deepseek-api` |
| 她自己的联网搜索 | **不需要端口 / 进程**（在插件进程内跑 Bing / DuckDuckGo） | `xi-websearch` |
| 三个游戏 | 我的世界服务端、星露谷 + SMAPI、杀戮尖塔 + CommunicationMod | `xi-mc` / `xi-stardew` / `xi-spire` |

---

## 2. 第一次装 / 换机 / 换克隆路径

```powershell
# 1) 依赖（仓库里 xi-* 互相引用）
node xi-plugins/tools/link-repo-deps.mjs

# 2) 还原 host profile（生成 package.json、拷 patch、pnpm install、重建 junction）
#    ⚠ 只在本机本来没有 profile / 真正换机时跑；它会用仓库源盖活档，先看下面的警告
node dsh/setup.mjs

# 3) 检查 junction 齐不齐（20261126 实测 44/44 全就位，应为 44）
node xi-plugins/tools/link-profile.mjs --check

# 4) 起宿主：启动 dsh 桌面版（D:\A大肥鱼\home\dsh\DeepSeek Harness.exe）
#    没有「启动机器人」这种命令了——旧栈的 launch/restart/stop 脚本 20261125 已删（它们拉的是已删除的 dist/index.js）
```

> **⚠ 本机活着的那份和仓库源已经不一样**：live `~/.dsh/profiles/desktop/cordis.patch.yml`（4,879 B）里有一段「本机追加」：`permission`（默认 danger-full-access）、`llm-pi-ai` 的 baidu 路由、`web` + `web-deepseek-api`（38090）、`session-query-sqlite`（`data/sessions-index.sqlite`）、`xi-dialog` / `xi-phone` 的 `privateSessionId: xi-qq-20261125`、`xi-live2d`、`xi-stickers`、`ui-conversation`、`ui-theme`。
> **直接跑 `dsh/setup.mjs` 会用仓库源（只有 5 个插件行、provider 是 deepseek-account）盖掉这些**，结果是：模型路由可能失效、每个工具调用都要审批、`recall_past` 索引没了、QQ 会话轮换对不上。跑之前先把追加段回写进 `dsh/cordis.patch.yml`（或先备份副本）。**换机时正确做法是：先比对两份 patch（`git diff --no-index` 或肉眼），把活档独有的段并进仓库源，再跑 setup；只在真正换机 / 换克隆路径时才跑，且跑前备份 `~/.dsh/profiles/desktop/cordis.patch.yml`。**
>
> **profile 的真相**：`dsh/cordis.patch.yml` 是源，`~/.dsh/profiles/desktop/cordis.patch.yml` 是副本，跑 `setup.mjs` 会用源覆盖副本（旧文件自动备份）。**本机临时改的东西会被冲掉**；要长期生效得先把活档追加段回写进仓库那份，再跑 setup。

---

## 3. 验证（能跑什么、不能跑什么）

### 3.1 现在能用的

| 目的 | 命令 |
|---|---|
| 语法 | `node --check <文件.js>` |
| 她的整体自检 | `node xi-plugins/tools/selfcheck.mjs`（20261126 实跑**全绿 / exit 0**；历史教训：审查当天它 exit 1，原因是 `xi-numen` 没进 bundle 依赖 / setup 清单 / 面板分组——补齐后才转绿，所以**跑完永远看输出**，❌ 清零才算通过） |
| profile / 依赖体检 | `node xi-plugins/tools/preflight.mjs`、`doctor.mjs` |
| 插件包各自的离线自检 | 各包自带的 `--selftest`（如 `pet:local-check` 走 `electron-live2d`） |
| 真的跑一遍 | **重启宿主 + 真派一活 / 真看提示词**，看结果，不靠猜 |

### 3.2 现在跑不了的（别再当验证手段）

**`package.json` 里旧栈那批 `<域>:check` 一个都不剩了**（现在只剩 `pet:check` / `reboot:check` 两个现行自检，跟旧栈无关）；旧的 66+ 个旧栈自检已在 20261125 清走（`data/trash/scripts-旧栈-20261125/`，共 71 个文件：68 `.ts` + 3 `.js`）。**看到任何文档提「跑 `<域>:check`」都按已失效处理。**

真正还残留的旧栈东西是 `scripts/start.js`、`scripts/self-check.ts`（仍引用 `dist/index.js`；`self-check.ts` 还有 4 处 import 已删的 `../src/*`）和 `dist/spire/bridge.js`（无引用）——它们不是验证手段，是待清理残留。

---

## 4. 常见问题

| 现象 | 处理 |
|---|---|
| 新会话建不出来，报 `agent-preset/invalid … never started` | preset 里挂了个加载不了的插件行。去 `xi-preset/index.js` 的插件列表逐个查（`list_agents` / 宿主日志会指名） |
| 派子智能体报 `Unknown agent preset` | `tool-subagent` 的 `agentPreset` 填了不存在的 id。她要的默认值是 `standard` |
| 改了插件但没效果 | **没重启宿主**。代码、preset、profile 改动都要重启（会话里用 `dsh_restart`） |
| 改了 patch，重启又变回去 | 我改的是 `~/.dsh/profiles/**`，被 `setup.mjs` 覆盖了。改仓库的 `dsh/cordis.patch.yml` |
| 界面里她说话好好的，QQ 没消息 | OneBot 端没连上，或 `xi-dialog` 的 `privateSessionId` 不对——**要和 `xi-phone`、`xi-own-time.selfSessionId`、`.env` 的 `XI_PRIVATE_SESSION_ID` 四处一致**（本机都是 `xi-qq-20261125`） |
| `SessionAlreadyOwnedError` | 同一条会话被两个宿主同时占着（比如我开了第二个做测试）。关一个；起测试宿主时 `XI_REPO_ROOT` 必须指到仓库**外** |
| 一个命令都跑不了（`0xC0000142` 之类） | 先怀疑宿主，重启宿主；不要先怀疑代码 |
| 她晚上自己说话 / 不说话 | 看 `xi-own-time` 的 `enabled` 与 `selfSessionId`（`xi-proactive` 已退役，改它没用） |
| 表情包 / 画图突然说「没开通」 | `xi-persona-prompt` 的 `stickerEnabled` / `imageEnabled` 没传到（在 `xi-preset` 的 `config.persona` 里配） |

---

## 5. 相关文档

| 想知道 | 看 |
|---|---|
| 执行纪律、汇报模板、文档流转 | `AGENTS.md` |
| 她为什么是「人」不是客服 | `AGENCY.md` |
| 现在代码长什么样、链路怎么走 | `ARCHITECTURE.md` |
| 某个功能现在是什么样 | **`md/features/` 尚未重建**；暂看 `ARCHITECTURE.md` + `xi-plugins/` 代码 |
| 迁移期怎么搬的（历史） | `data/trash/md-20261125-旧档/migrate/`，或 `data/backups/md-归档-20261125.zip` |
| 运维脚本各自干什么 | `xi-plugins/tools/README.md` |