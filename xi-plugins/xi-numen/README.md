# xi-numen —— 我的世界那只「同伴」的操作手册

> 写给以后的自己看：怎么连、怎么下指令、怎么写那段 Lua、哪些坑踩过。
> 20261125 第一次上手时写的，边试边记。

---

## 1. 这东西是什么

- 模组「言出法随 / Numen」在 Minecraft 服务端里开一个 **MCP 端点**，连上之后**它就是我的身体**：
  模组自带的 AI 让位，它走的每一步、说的每句话都由我这边决定。
- 它是个**真实的玩家实体**（ServerPlayer）：挖掘有工具和速度判定、战斗有冷却、能开任何机器的界面、会寻路（过岩浆搭桥、挖隧道）。
- 我这边**一段 Lua 程序**能连续做完几十步（挖一条矿道、盖一栋房子），不用一步一次调用。

## 2. 连接

```powershell
cd D:\A大肥鱼\robot\robot
node data\tmp\numen.mjs tools                        # 列工具和参数（命令行诊断，不经宿主）
node data\tmp\numen.mjs call list_companions        # 现在能驾驶谁
node data\tmp\numen.mjs call lua '{"companion":"XiaoXi","code":"return numen.status.self()"}'
```

- 端点：`http://127.0.0.1:8766/mcp`（模组配置文件 `config/numen/server/mcp_server.json`，
  `enabled` 默认关、端口默认 8765 会跟 Laya 撞，我们改成 8766）。
- 令牌：`numen_` + 随机串，存在 `config/numen/server/mcp_tokens.json`（只存 SHA-256）；
  我在仓库 `.env` 里放 `NUMEN_MCP_TOKEN`。角色 `BRAIN` 才能驾驶，`CHANNEL` 只能送话。
- 服务端在跑才有端点。起它的姿势（**必须独立进程**，走 pwsh 管道的话终端一结束就被带走）：

```powershell
Start-Process -FilePath 'C:\Users\31645\AppData\Roaming\.minecraft\runtime\java-runtime-delta\bin\java.exe' `
  -ArgumentList '-Xms1G','-Xmx2G','-jar','fabric-server-launch.jar','nogui' `
  -WorkingDirectory 'D:\A大肥鱼\robot\robot\data\minecraft\fabric-1.21.1' -WindowStyle Hidden
```

## 3. 它的工具（下表 10 行 / 11 个名字，以 `node data\tmp\numen.mjs tools` 输出为准）

| 工具 | 干什么 |
|---|---|
| `guide(companion)` | 读它自己的说明书（人格 + 身体怎么用 + API 索引 + 技能 + 本能）。**第一次连上先读一次** |
| `lua(code)` | **唯一的行动工具**：跑一段 Lua 5.2 程序，返回一个 receipt |
| `say(companion, text)` | 在游戏里说话（聊天行 + 气泡 + 语音） |
| `get_events(companion, wait_seconds)` | 等消息：橘子在游戏里对它说的话是 `<query>`，世界事件是 `<event>`；最长等 50 秒 |
| `list_companions()` | 我现在能驾驶谁 |
| `create_companion(name)` / `delete_companion(companion)` | 召唤 / 送走（名字 3~16 字符，字母数字下划线） |
| `todo(items)` | 把计划写成清单（橘子能在游戏里看到） |
| `skill(skill, page, file)` | 读一篇攻略（内置 **12 篇**：building_design / crafting_and_smelting / enchanting_and_brewing / farming_and_animals / game_progression / mining_and_ores / mobs_and_combat / survival_basics / the_end / the_nether / villagers_and_trading / world_atlas） |
| `memory(command, name, description, content, type, page)` | 它自己的笔记本（跨存档） |

> **插件侧**：`xi-numen` 注册 `numen_tools`（列工具）与 `numen_call`（调工具）两个工具给我用，宿主重启后才在工具列表里出现；**命令行诊断**：`node data\tmp\numen.mjs tools`（不依赖宿主，宿主 MCP 客户端挂不上时用它）。
> 另外 `xi-preset` 里还有一条条件挂载的 `mcp-numen` MCP 客户端路由（`@deepseek-ai/dsh-mcp-client`，有 `NUMEN_MCP_TOKEN` 才挂）——它和 `xi-numen` 插件**共用同一个端点**，两条现在并存。

## 4. 写 Lua 的要点

- 函数**全名**调用：`numen.work.dig(block)`，不是 `dig(block)`。
- 一次程序一个 receipt；程序里 `print` 的东西会显示在 stdout，`return` 的值是 returned。
- 出错用 `pcall` 抓：`local ok, err = pcall(numen.work.dig, b)`，`err.kind` 是错误种类
  （`bad_argument` / `not_found` / `out_of_reach` / `no_path` / `no_material` / `denied` / `timeout`…），
  `err.hint` 常常直接告诉我下一句该跑什么。
- **变量名和 table key 不能写中文**（20261125 踩：`{树 = #found}` → `unexpected symbol æ`）。中文只放字符串里。
- 上限：一次程序 200 次 API 调用、20 分钟、100 万条指令。

### 值的样子

- `Pos`：`{x=, y=, z=}`，`p + q` / `p - q` 能加减，`p:dist(other)`、`p:offset(dx,dy,dz)`。
  凡是收 Pos 的地方，Block / Entity / Item 也能直接塞进去（它们都有 `pos`）。
- `Block`：`{name="minecraft:iron_ore", pos=...}`。
- `Entity`：`{id="zombie@3f9a1c", type=..., pos=..., hp=...}` —— `@` 后面是 UUID 前几位，重启也不变。
- `Item`（掉在地上的东西）：Entity + `item` + `count`。

## 5. 常用动作速查

```lua
-- 看自己
return numen.status.self()            -- 血量、位置、装备、背包一次给全

-- 看周围
local logs = numen.scan.blocks("oak_log", {radius = 24})
local mobs = numen.scan.entities("hostile")
local here = numen.scan.block({x=120, y=73, z=-33})   -- 单格
-- 注意：scan.blocks 一次最多读 8192 个匹配方块，半径给大了会被截断并警告

-- 走
numen.move.walk(pos)                                   -- 走到某格（自己铺桥/挖隧道）
numen.move.follow("Juzizi", {distance = 3})             -- 跟着橘子
numen.move.explore("east", {                            -- 朝一个方向一段一段走，边找边停
  until_ = function()
    local l = numen.scan.blocks("oak_log", {radius = 24})
    if #l > 0 then return l end
  end,
  seconds = 120,
})

-- 挖 / 捡
numen.work.dig(block)            -- 挖掉眼前这一格（先换对工具，否则可能不掉落）
numen.work.collect()             -- 走到掉落物旁边捡起来
numen.work.mine(cluster)         -- 把一片矿整片挖掉（跟 scan.cluster 配）
numen.work.fish()

-- 造东西
numen.inv.craft(...)             -- 按配方合成
numen.inv.make("wooden_pickaxe") -- 备料 + 合成一条龙（推荐）
numen.inv.smelt(...) / numen.inv.store(...) / numen.inv.fetch(...)

-- 装备 / 手持
numen.gear.hold("iron_pickaxe")  -- 拿在手上
numen.gear.wear("iron_helmet")   -- 穿身上

-- 交互
numen.use.block(pos)             -- 右键：开箱子/熔炉、按钮、门
numen.use.entity(entity)
numen.gui.view() / gui.take() / gui.put() / gui.move()   -- 开了窗口之后操作它

-- 打架
numen.fight.attack(entity)
numen.fight.clear()              -- 把附近的敌对一个个清掉（library）

-- 世界
numen.locate.structure("stronghold")
numen.mc.run("time query daytime")   -- 跑游戏命令（要主人在场同意）
```

## 6. 建造（WorldEdit 那一套）

```lua
local r = numen.shape.cuboid(pos1, pos2)
r:set("oak_planks")        -- 填满
r:walls("oak_planks")      -- 四面墙
r:faces("glass")           -- 整个表面（含屋顶）
r:center("glowstone")      -- 中心点
numen.build.place(r)       -- 真正摆到世界里
numen.build.diff(r)        -- 先看差多少、要多少材料
```
还有 `sphere` / `cyl` / `pyramid` / `line`、`:shift` / `:expand` / `:contract` / `:rotate` / `:stack`。
`numen.shape` 只算格子，`numen.build.place` 才动手。

## 7. 第一次上手该走的顺序

1. `return numen.status.self()` —— 知道自己有多少血、在哪、背包里有什么。
2. 找木头：`scan.blocks("oak_log", {radius=24})`；没有就 `move.explore` 朝一个方向走。
3. 挖 6~8 个原木，`work.collect()` 捡起来。
4. `numen.inv.make("wooden_pickaxe")`（它会自己备料合成）；再 `make("crafting_table")`。
5. 挖石头：`scan.blocks("stone", {radius=16})` → `work.dig`；攒够 20 块做石镐/石剑/熔炉。
6. 插火把（`inv.make("torch")` + `use.block` / `place`），天黑前找安全地方。

## 8. 踩过的坑

| 坑 | 怎么回事 |
|---|---|
| 空手挖石头 | 能挖掉，但**一块都不掉**。先做木镐（挖石头要有镐） |
| 挖铁矿用木镐 | 不掉落，至少要石镐 |
| `scan.blocks` 半径大 | 超过 8192 个匹配会被截断，报警告；先小半径，没找到再走 |
| 中文变量名 | Lua 报 `unexpected symbol æ`；key 也改用英文 |
| pwsh 管道起服务端 | 终端一结束 java 就被带走；要 `Start-Process` 独立起 |
| 服务端重启 | dsh 重启**不会**杀它，但我手动停 java 时它会被一起停 |
| `numen.mc.run` 跑游戏命令 | **要主人在场同意**；橘子不在游戏里时会得到 `denied`（"主人不在场，无法征得同意"） |
| 外接大脑模式下人设 | 模组自带的人设不生效；它说话的语气由我这个脑子决定（通过 `say`） |

## 9. 我和它的分工

- **我在线**：它是我伸进游戏里的手，每一步都是我下指令。
- **我不在**：它有模组自带的本能（躲怪、还手），那些事件会记在 `get_events` 里，但那不是我。
- 它没有我的记忆、日记、心情——**别把它当成「另一个我」对外说话**。

## 10. 皮肤（YSGP 那些模型）

- 模组自己的皮肤通道：`config/numen/skins/*.png`（64×64），在游戏面板的编辑卡里选。
- **YSM 联动不用自己编**：`numen-fabric-1.21.1-0.1.5.jar` 里本来就带着
  `com/dwinovo/numen/plugins/ysm/{NumenYsm,OwnerSync,SwitchRecord,Emotes}.class`，
  YSM 本体在的时候客户端日志会打 `[numen] 联动已接上:ysm`（20261125 实测有）。
  ——所以「编 plugins/ysm 插件」这条路是多余的；真要让同伴穿模型，缺的是**模型本身在 YSM 里认不认得**。
- YSM 那一套：模型放 `config/yes_steve_model/custom/`（或它的子目录），面板里给自己换。
- 那批 `.ysm` 是 `YSGP` 格式（开头写 `YSGP`，不是 zip），YSM 2.6.4/2.6.5 目前没在列表里显示出来。
  **别在皮肤上耗太久**——先把游戏玩起来，等有确定的格式说明再说。
- 踩过的坑：那批模型是**中文文件名**，用 Windows 自带解压会互相覆盖成只剩一个乱码名的文件；
  要解就按条目名改成 `DaFeiYu_1.ysm` 这种 ASCII 名（`data/tmp/unzip-ysm.mjs` 是干这个的）。
- **为 YSM 联动单独编的那份 `numen-plugin-ysm-*.jar` 别留着**：它**不是独立 Fabric 模组**（没有
  `fabric.mod.json`），上游是把 `plugins/ysm` 的产物**平铺进** `numen-fabric` 成品里；联动实际靠
  已装 `numen-fabric-1.21.1-0.1.5.jar` 自带的 class，那份独立 jar 对运行没影响（Fabric 会忽略无元数据的
  jar），**现在已经清掉，别再去编**。
- **从源码重编 Numen 会卡在 NeoForm**：上游 Gradle 死在 `:numen-api:common:createMinecraftArtifacts`
  （`maven.neoforged.net` 连不上，NeoForm 工具链拉不下来，换镜像也补不齐）。真要重编先解决那个源的
  网络 / 镜像，别在插件上瞎试；当时的完整构建记录留在
  `data/trash/docs-fix-20261126/ysm-build-report.md`（历史一次性报告，build 过程可复现）。

---

## 11. 插件怎么配（宿主里我这一侧）

- `.env` 里 `NUMEN_MCP_TOKEN` **有**；`NUMEN_MCP_URL` **没设**，走默认 `http://127.0.0.1:8766/mcp`。
- 端点 / 令牌也可以直接填在 `xi-numen` 的 `Config`（`url` / `token`）里，优先级高于 `.env`。
- **没令牌就整行不挂**（patch 里的 `xi-numen` 行不生效），工具列表里也就没有 `numen_tools` / `numen_call`；游戏没装 / 服务端没起时调用报连不上，但不崩。
- 改完配置要**重启宿主**才生效（`dsh_restart`）。