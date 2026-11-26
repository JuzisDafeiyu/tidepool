# 星露谷桥 mod（XiStardewBridge）

27 号「玩星露谷」S1 的 C# 侧：**在游戏里写状态、从文件读命令**。

> **当前状态：编译通过（20261030 起），真机在跑（20261101）。**
> 本机 `dotnet` 6.0.428、星露谷 + SMAPI 已装（默认 `E:\steam\steamapps\common\Stardew Valley`）。
> 改完必做：`dotnet build -c Release` → 把 `bin\Release\net6.0\XiStardewBridge.dll` 复制到
> `<游戏目录>\Mods\XiStardewBridge\`（**游戏开着时这个 DLL 被占用，必须先退游戏**）→ 再开游戏。

---

## 一、它做什么

| 方向 | 文件 | 频率 | 内容 |
|---|---|---|---|
| 游戏 → Node | `state.json` + `state.seq` | 每 200ms | 游戏内时间 / 位置 / 体力 / 钱 / 手里拿的是什么 / **脚下那格**（`standing`）/ **正在走向哪**（`walking = { x, y, steps }`）/ **写手 pid**（认「两个实例抢写」）/ 背包（前 24 格）/ 附近 12 格（作物、**空耕地**、机器、箱子、NPC，**按远近排序后截 40 条**）/ **这张图的出口**（`exits`）/ 时间诊断（`timeDiag`，含 `pauseWhenOutOfFocus`）/ 最近一条命令的回执 |
| Node → 游戏 | `command.txt` | 每 150ms 轮询 | 一行 JSON：`{"id":1,"cmd":"goto","x":41,"y":12}` |
| 急停 | `data/STV_STOP` | — | 存在则 Node 不发命令（mod 侧不清队列，靠 Node 拦住） |

**动作**：`goto` / `use` / `touch` / `plant` / `sleep` / `say` / `select` / `host` 八条。
其余（`pick` / `shop` / `stv_auto` …）等后续。

> **`goto` 跨图（20261101）**：带 `location` 而当前不在这张图时，先走到本图通往它的**门口**，
> 切图由游戏自己完成（踩上去就 warp）；到了再发一次 `goto` 走具体格子。
> 找不到路（目标格在别的地图 / 被挡住）会**如实说走不到**，不再回「开始走向」。
> **老农舍的门比地板凸出一格**、四向寻路进不去 → 走不到门口那格时直接用游戏自己的
> `Game1.warpFarmer` 送出门外（与踩上门那格等价），回执写明「门口那格站不进去，是这么出去的」。
>
> **`use` 的 power 传 1**（与游戏自己的 `Farmer.useTool` 一致）。传 0 时锄头的体力公式
> `2*power - FarmingLevel*0.1` 恒为 0 或负数 → 体力一点不掉，真机上会被误判成「锄头没接上」。
> 回执现在给「动手前 → 动手后」（`空地 → 耕地（空）` / `那格没变化 + 为什么`）。

三条硬约定（历史设计：`data/trash/md-20261125-旧档/archive/玩星露谷/玩星露谷.md` §4.1；现协议以本文件 §1 为准）：

1. 所有文件 **UTF-8 无 BOM**（有 BOM 会让 Node 的 `JSON.parse` 直接炸）；
2. 原子写（先 `.tmp` 再 replace）——Node 可能正在读；
3. **同 `actionId` 不重复执行**（Node 等不到回执会重发，重复播种 / 重复扣体力就出在这儿）。

---

## 二、编译

```powershell
# 1. 装 .NET 6 SDK（或更高，但 TargetFramework 要跟着改）
winget install Microsoft.DotNet.SDK.6

# 2. 确认版本 ≥ 6
dotnet --version

# 3. 编译（GamePath 指向你的游戏目录）
cd stardew-mod\XiStardewBridge
dotnet build -c Release -p:GamePath="E:\steam\steamapps\common\Stardew Valley"
```

产物：`bin\Release\net6.0\XiStardewBridge.dll`（Debug 在 `bin\Debug\net6.0\`）。

> **20261030 首次编译通过（0 错误）**。当年写的时候没编译器，这次一次改掉 5 处：
> ① csproj 的 XML 注释里有连续减号（写了 `dotnet` 的长参数）→ XML 不允许，去掉；
> ② `Actions.cs` 缺 `using StardewValley.Pathfinding;` —— 1.6 把 `PathFindController` 挪进了这个命名空间；
> ③ `ModEntry.cs` / `CommandReader.cs` 缺 `using StardewValley;`（`Game1` 在根命名空间）；
> ④ `new Crop(seed.ParentSheetIndex, …)` → `seed.ItemId`（1.6 第一参数是 **string**，不是 int）；
> ⑤ `npc.isMoving` → `npc.isMoving()`（是方法不是属性）。

---

## 三、安装

1. 把 `manifest.json` + `XiStardewBridge.dll` 一起拷到 `<游戏目录>\Mods\XiStardewBridge\`；
2. 第一次启动后会在同目录生成 `config.json`，**`BridgeDir` 留空**（20261101 起已废弃，填了也不用）：

```json
{
  "BridgeDir": "",
  "StateIntervalMs": 200,
  "CommandIntervalMs": 150,
  "NearbyRadius": 12,
  "Enabled": true,
  "MaxInventorySlots": 24
}
```

> **桥目录只认环境变量 `STV_BRIDGE_DIR`**，由 Node 的 `StvSession` 启动游戏时注入（绝对路径）。
> 没有这个变量的实例 = **不是机器人拉起来的**（橘子自己双击开的窗口）→ **不写状态、不接命令、不记聊天**，
> SMAPI 日志里会打一条「桥已停用：…」，这是**正常现象**，不是配错。
>
> 为什么改成这样：同机双开时两个实例读的是同一份 `config.json`，靠它区分不了谁是谁；
> 而「客户端实例」只要停在**标题界面**，`IsWorldLoaded()` 就是 false → 旧判据 `IsFarmhand()` 认不出来，
> 它会照样写 `inGame:false` 盖掉 host 的真状态、还抢走 `command.txt` 回「还没读档进农场」。
> 环境变量与「在标题还是在农场」无关，才判得准。

3. 多人时不需要再手工关 `Enabled`：客座实例若由橘子手动打开，它会因为没有 `STV_BRIDGE_DIR` 自动停用；
   即便它是由机器人拉起的，`IsFarmhand()` 也仍然兜底（进世界后不参与桥）。

---

## 四、真机必核清单（写的时候不确定，按怀疑程度排序）

| # | 位置 | 不确定什么 | 怎么确认 |
|---|---|---|---|
| ① | `Actions.cs` `Goto` | `new PathFindController(player, location, target, 500)` 的签名（1.6 换过几轮） | ✅ **编译期已解决**（补 `using StardewValley.Pathfinding`）；剩「跑起来是不是真的走」待运行时 |
| ② | `Actions.cs` `Use` / `Sleep` | `location.checkAction(Location, Rectangle, Farmer)` 的参数顺序 | ✅ 编译通过；剩「对着空地按右键能不能锄地」待运行时 |
| ③ | `Actions.cs` `Plant` | `new Crop(seed.ParentSheetIndex, x, y, location)` ——1.6 起种子索引可能是 `ItemId`（string） | ✅ **已改 `seed.ItemId`**（原来确实报 int→string）；剩「种下去是不是杂草」待运行时 |
| ④ | `Actions.cs` `Sleep` | 床是不是 `BedFurniture` 且在 `location.furniture` 里 | ✅ 编译通过；剩「在屋里 sleep 能不能找到床」待运行时 |
| ⑤ | `StateWriter.cs` `BuildNearby` | `location.objects` / `terrainFeatures` / `characters` 在 4.x 是否仍是这几个字段名 | ✅ **编译期已解决**（字段名都对）；剩「`state.json` 里 `nearby` 是不是空的」待运行时 |
| ⑥ | `StateWriter.cs` `CropName` | `ItemRegistry.Create($"(O){id}")` 能不能拿到作物名 | 拿不到会退成 `作物#id`，不影响功能 |
| ⑦ | 全局 | **「游戏窗口未激活时暂停」必须关掉**（游戏设置里默认是**选中**） | ✅ **20261101 起由 mod 自己关**（`ModEntry.ForceUnfocusedPlay`：`GameLaunched` + 每 tick 置 `Game1.options.pauseWhenOutOfFocus = false`）；会被设置界面重新勾上也没关系，下一拍又改回来。状态 `timeDiag.pauseWhenOutOfFocus` 可复核 |
| ⑧ | `Actions.cs` `Goto` | 门口那格寻路走不过去 / 目标格在另一张图 | ✅ **20261101 真机定位**：目标在别的图 → `findPath` 返回 null → 一步不动却回「开始走向」。现在找不到路如实报错；带 `location` 时先走到 `location.warps` 里的门口，切图交给游戏 |
| ⑨ | `Actions.cs` `Use` | 镰刀能割草，锄头四回都不生效、体力一直 270 | ✅ **20261101 按游戏源码校准**：`power` 必须传 1（传 0 时体力公式恒 0/负数）；锄不成多半是游戏规则（那格有草 / 石头 / 不是可耕地），回执现在直接说「动手前 → 动手后」与没变的原因 |

---

## 五、自检（不需要游戏的那半边）

**当前没有离线自检入口**——协议层断言脚本随 20261125 的单测清理一起删了（`package.json` 里也没有 `stv:bridge-check`），别再找它。

要验只能真机：开游戏 → 看 `state.json` / `state.seq` / `command.txt` / 回执对不对（状态解析、`state.seq` 优先、命令自增 id、回执按 id 对、超时不算失败、急停拒发、心跳超时判死、`resetFiles` 这些都靠真机观察）。

---

## 六、文件清单

| 文件 | 职责 |
|---|---|
| `manifest.json` | SMAPI 清单（`MinimumApiVersion: 4.0.0`） |
| `XiStardewBridge.csproj` | net6.0 + 引用游戏与 SMAPI 的 dll |
| `BridgeConfig.cs` | `ModConfig`（BridgeDir **已废弃** / 间隔 / 半径）与 `BridgePaths.TryCreate`（**无 `STV_BRIDGE_DIR` 就返回 null = 本实例不参与桥**；三个文件路径） |
| `ModEntry.cs` | 入口：先判「是不是机器人拉起的」（环境变量），再按游戏内时间节流，200ms 写状态 / 150ms 读命令；读档归零 seq；回标题写 `inGame:false`；**强制关掉失焦暂停** |
| `StateWriter.cs` | 状态序列化 + 原子写 + seq；`actionable` 与 `menu` 判定；`held` / `standing` / `exits` / 空耕地（`kind: soil`，附近按远近排序后截 40 条）/ `timeDiag` |
| `TileInfo.cs` | 「这一格上有什么」的统一说法（`use` 回执的前后对照、状态里的 `standing` 共用；`Diggable` 判据与锄头一致） |
| `CommandReader.cs` | 读命令（读到即删）+ **同 id 不重复执行** + 回执 |
| `Actions.cs` | `goto`（含跨图走门口、找不到路如实报）/ `use`（工具 `DoFunction`，power=1，回执给前后对照）/ `touch` / `select` / `plant` / `sleep` / `say` / `host` |
