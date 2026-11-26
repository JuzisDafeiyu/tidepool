# xi-memory —— 汐的记忆（dsh 插件，新实现）

> 这是迁移后的**新模块文档**（用户 20261101 定：每搬一个模块重写文档，切主后删旧文档）。
> 旧实现对应 `src/memory/*`（LangChain 栈；旧栈已删，仅作溯源），本文只描述新实现，不复述旧实现。

## 它是什么

把旧栈 MongoDB 里的记忆（`messages` 原话 / `memories` 记忆条目）接进 dsh，对外只暴露一个 `ctx.xiMemory` 服务，让上层（对话核心、主动性、工具）不再分辨「原话 / 记忆 / 经历」。

**一句话**：`session 管这一段，Mongo 管这半年`（历史设计：`data/trash/md-20261125-旧档/`）。短期上下文交给 dsh session，长期记忆留 Mongo，结构与字段一个没动。

## 对外服务（`inject: ['xiMemory']`）—— 主要方法（节选）

| 方法 | 作用 | 读 / 写 |
|---|---|---|
| `ready` | 是否连上 Mongo | — |
| `stats()` | messages / memories 条数 | 读 |
| `recentMessages(opts)` | 最近原话（默认私聊、72h、2000 字内） | 读 |
| `searchMemories(keyword)` | 分词打分召回（中文单字+双字） | 读 |
| `searchMemoriesSemantic(keyword)` | 语义召回：关键词粗筛 40 → 本地 Ollama 嵌入 → 余弦重排 | 读 |
| `profileMemories()` | 画像类记忆（type=profile / importance≥4） | 读 |
| `buildNarrative(opts)` | 拼成人话一段（供注入），支持 semantic | 读 |
| `cachedNarrative()` | 同步读缓存（给 `systemPrompt.context`） | 读 |
| `refreshNarrative()` / `refreshForTopic(text)` | 刷新缓存（定时 / 按当前话题主动想起） | 读 |
| `appendMessage(draft)` / `saveMemory(item)` | 写原话 / 写记忆条目（`writeEnabled` 时才写） | 写 |
| `extractAndSave(conversation)` / `extractFromRecent()` | 自动提炼记忆 | 写 |
| `noteExperience(entry)` / `experienceLines(days)` / `recentExperience(days)` | 经历写入 / 读取 / 周回顾原料 | 写 / 读 |
| `listDueFollowUps(limit)` / `dueBrief()` | 到期惦记（该问问她上次说的事了） | 读 |
| `digestTick()` / `readDigest()` | 对话摘要滚动 / 读回摘要 | 写 / 读 |
| `getMemory(key)` / `pinnedMemories()` / `opinionMemories()` | 按 key 取单条 / 关系档案 / 她的观点 | 读 |
| `weeklyReviewText(days)` | 周回顾文本 | 读 |

## 数据（不动）

- Mongo：`qq_bot` 库，`messages` / `memories` 集合，字段与旧栈一致。
- 连接参数**优先读插件 Config**（`mongoUri` / `dbName` / `ownerId`）。注意 Config 自带默认值（`mongodb://127.0.0.1:27017` / `qq_bot`），所以本机活 patch 里**没有** `xi-memory` 行、就是走默认值；`ownerId` 默认空时会先回退 `xi-core` 的 `ownerQq`、再回退 `.env` 的 `OWNER_QQ`（本机有）。`.env` 的 `MONGODB_URI` / `MONGODB_DB` 只在 Config 值为空时兜底（宿主 cwd 不是仓库根，dotenv 不会自动加载，插件自己读 `.env`）。

## 配置

| 键 | 默认 | 作用 |
|---|---|---|
| `mongoUri` | `mongodb://127.0.0.1:27017` | 连接串（Config 自带默认值；值为空时才用 `.env` 的 `MONGODB_URI`） |
| `dbName` | `qq_bot` | 库名 |
| `ownerId` | 空 | 记忆归属（橘子 QQ）；空时回退 `xi-core.ownerQq`、再回退 `.env` 的 `OWNER_QQ`，三处都空才不写记忆 |
| `writeEnabled` | false（`.env` 的 `MEMORY_WRITE_ENABLED=true` 可开） | 把对话写回 Mongo（原话 + 自动提取） |
| `extractEvery` | 6 | 每多少条用户消息自动提炼一次（0 = 不自动） |
| `digestEnabled` | false | 对话摘要（L1 段 + 日/月/远期卷滚动） |
| `memoryTopK` | 10 | 每轮注入的记忆条数上限 |
| `pinnedMax` | 50 | 关系档案（pinned）上限：超了只降级最老最低一条，不删 |
| `embedBaseUrl` / `embedModel` | `127.0.0.1:11435` / `BAAI/bge-small-zh-v1.5` | 本地嵌入服务地址 / 模型（留空=默认） |
| `embedAutoStart` | true | 启动时自动拉起嵌入服务（起不来只 warn，检索退关键词） |
| `reflectionEnabled` | false | 记忆凝练（每周把零碎记忆熬成一条「想明白了什么」） |
| `reflectionDays` / `reflectionMaxItems` / `reflectionMaxChars` | 7 / 40 / 220 | 凝练周期 / 一次最多几条原料 / 一条字数上限 |
| `experienceFromMongo` | false | 「这几天做过什么」读 Mongo 合并库而不是 `data/experience` |
| `playPrefStep` | 0.2 | 玩手机 / 玩游戏的喜好涨幅（做一次最多加这么多） |
| 跨会话原话窗口 | `recentTurns=30` / `recentChars=2000` / `recentWindowH=72` | **运行默认值，未暴露成 UI 键** |

## 降级

连不上 Mongo → `ready=false`，所有读返回空，不崩；语义召回嵌入失败 → 退回分词关键词。宁可「没想起来」，不编。

## 变更记录

### 20261101 · 新建

- 接旧栈 Mongo（读）；`buildNarrative` 人话版；语义召回；按话题刷新缓存。

### 20261126 · 文档审查

- 数据来源改成「Config 优先、`.env` 兜底」（代码 L222–223 实际行为，旧文写成只读 `.env`）；**订正**：活 patch 里没有 `xi-memory` 行、走的是 Config 默认值，`ownerId` 实际经 `xi-core.ownerQq` / `.env` 的 `OWNER_QQ` 兜底——「留空 = 不写记忆」只在三处都空时成立。
- 补全配置表（`mongoUri` / `ownerId` / `writeEnabled` / 摘要 / 凝练 / 嵌入等）与方法表（原 9 个只列了读通路）。
