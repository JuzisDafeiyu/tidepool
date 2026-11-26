using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using Microsoft.Xna.Framework;
using StardewModdingAPI;
using StardewValley;
using StardewValley.Characters;
using StardewValley.Pathfinding;
using StardewValley.TerrainFeatures;

namespace XiStardewBridge;

/// <summary>
/// 写状态（27 号 §4.1）：每 200ms 一次 state.json + state.seq。
///
/// 三条硬约束：
///   ① UTF-8 **无 BOM**（`new UTF8Encoding(false)`）——有 BOM 会让 Node 的 JSON.parse 直接炸；
///   ② 原子写：先写 `.tmp` 再 replace，Node 可能正好在读；
///   ③ 体积 &lt; 200KB：只给「附近 12 格」和「前 24 格背包」，别塞整张地图。
///
/// **真机核对点**（本机无 .NET 6 / 无游戏，全部未编译验证）：
///   - 字段名 `objects` / `terrainFeatures` / `characters` 在 SMAPI 4.x 上是否仍是这几个；
///   - `Crop` 的成熟判断（这里用 `HoeDirt.readyForHarvest()`）；
///   - 作物名字（这里走 `ItemRegistry` 查，查不到给 `作物#id`）。
/// </summary>
/// <summary>
/// 世界加载判据——**不用 SMAPI 的 `WorldState.IsWorldLoaded()`**。
///
/// 20261031 真机踩到：自动读档走 `SaveGame.Load`（底层入口），绕过了 SMAPI 的读档检测，
/// 所以读档完成后 `WorldState.IsWorldLoaded()` 仍然是 false（但游戏数据已经加载好了：
/// `gameMode=3`、`currentLocation=FarmHouse`、`player` 有值）。
/// 这里改用游戏自己的状态判断「世界加载好了」，不依赖 SMAPI 的检测。
/// </summary>
public static class WorldState
{
    public static bool IsWorldLoaded() =>
        Game1.currentLocation != null && Game1.player != null;
}

public sealed class StateWriter
{
    private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        // 中文不转义：Node 那边要直接给人看（也省一点体积）
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private readonly BridgePaths _paths;
    private readonly IMonitor _monitor;
    private readonly ModConfig _config;
    private int _seq;

    /// <summary>空耕地最多报几格（再多就是铺满状态、纯烧 token；一块田看一眼就够）</summary>
    private const int MaxSoilEntries = 12;

    /// <summary>附近最多报多少条（按远近排完再截断，远的那头先丢）</summary>
    private const int MaxNearbyEntries = 40;

    /// <summary>最近一条命令的回执（CommandReader 执行完设置它，下一次写状态带出去）</summary>
    public ActionReceipt? LastReceipt { get; set; }

    public StateWriter(BridgePaths paths, IMonitor monitor, ModConfig config)
    {
        _paths = paths;
        _monitor = monitor;
        _config = config;
    }

    /// <summary>新档 / 重新读档：seq 归零、回执清掉（Node 靠 id 对，不会误认旧回执）</summary>
    public void ResetSeq()
    {
        _seq = 0;
        LastReceipt = null;
        WriteAtomic(_paths.SeqFile, "0");
    }

    /// <summary>不在游戏里（回标题 / 还没读档）</summary>
    public void WriteNotInGame()
    {
        WriteAtomic(
            _paths.StateFile,
            JsonSerializer.Serialize(new { at = NowMs(), seq = _seq, inGame = false, actionable = false }, JsonOptions));
    }

    /// <summary>在游戏里：完整快照</summary>
    public void WriteInGame()
    {
        _seq += 1;

        var state = new
        {
            at = NowMs(),
            seq = _seq,
            inGame = WorldState.IsWorldLoaded(),
            actionable = IsActionable(),
            menu = MenuName(),
            time = BuildTime(),
            // 诊断：时间为什么停着（paused / active / shouldTimePass）
            timeDiag = BuildTimeDiag(),
            /*
             * 写这份状态的是哪个进程（20261101）。
             *
             * 用两个实例跑同一份存档（同机双开 / 分屏）时，两边都会往同一个 `state.json` 写 →
             * Node 读到的位置会在两个人之间来回跳、时间会往回流。
             * 报个 pid，Node 那边才能一眼认出「不是坐标读错了，是两个人在抢着写」。
             */
            pid = Environment.ProcessId,
            player = BuildPlayer(),
            /*
             * 正在寻路走过去（20261101）。
             *
             * **真机第三报**：「位置读数会在两下之间跳」「设的 (54,18) 实际落在 (56,14)」——
             * `goto` 是异步的（回一句「开始走向」就返回），她在**走路途中**读状态，看到的是路过点。
             * 报出「正在走向哪、还剩几步」，她就知道这个坐标是「路上」，不是「终点」。
             */
            walking = BuildWalking(),
            // 20261101：手里拿的是什么。原先只有背包名列表，她读不到就只能凭空说「我切到锄头了」
            held = BuildHeld(),
            inventory = BuildInventory(),
            // 20261101：脚下那格是什么（她靠这个判断「站的地方能不能种」）
            standing = BuildStanding(),
            nearby = BuildNearby(),
            /*
             * 20261101：这张图的出口（踩上去游戏自己切图）。
             *
             * 起因：她在农舍里想出门，`goto` 报「开始走向」却一步不动——她要的目标格在
             * **另一张图**里，寻路根本找不到路。给她「门在哪、通往哪」，她才知道怎么出去。
             */
            exits = BuildExits(),
            /*
             * 回执必须是小写字段：Node 读 `lastAction.id` / `.ok` / `.detail`。
             * `LastReceipt` 是**强类型**，直接塞进匿名对象会按属性名序列化成
             * `{"Id":..,"Ok":..,"Detail":..}`（PascalCase）——20261030 真机踩到：
             * 动作真的执行了，Node 却一直说「没等到回执」。
             * 这里手工转成小写匿名对象，别再依赖序列化策略。
             */
            lastAction = LastReceipt is null
                ? null
                : new { id = LastReceipt.Id, ok = LastReceipt.Ok, detail = LastReceipt.Detail },
        };

        var json = JsonSerializer.Serialize(state, JsonOptions);
        WriteAtomic(_paths.StateFile, json);
        WriteAtomic(_paths.SeqFile, _seq.ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    /// <summary>
    /// 现在能不能动手（§4.1 约定 4：由 mod 判，不让 Node 猜）。
    ///
    /// 判据：世界已加载 + 有当前地图 + 不在过场 / 黑屏 / 死亡界面 + **游戏没被暂停** + 玩家能动。
    ///
    /// **20261031 补 `Game1.paused`**：之前漏了这条，导致「游戏被暂停（失焦 / 系统挂起）」
    /// 时还报 `actionable: true`，她会以为能动手，命令发出去却像石沉大海。
    /// </summary>
    private static bool IsActionable()
    {
        if (!WorldState.IsWorldLoaded()) return false;
        if (Game1.currentLocation is null) return false;
        if (Game1.eventUp) return false;
        if (Game1.killScreen) return false;
        if (Game1.fadeToBlack) return false;
        if (Game1.paused) return false;
        // 20261101：菜单开着时游戏照样「能动手」地报 true，但她其实按什么都没用——
        // 报出来让她知道是「界面挡着」而不是「桥断了」
        if (Game1.activeClickableMenu is not null) return false;
        if (!Game1.player.CanMove) return false;
        return true;
    }

    /// <summary>
    /// 时间为什么停着（诊断用）。
    ///
    /// 20261031 真机踩到：`timeOfDay` 一分钟都不涨，但 `actionable` 报 true、`menu` 为空，
    /// 光看现有字段分不清是「游戏暂停」「窗口失焦」「TimeSpeed 冻结」还是「配置没生效」。
    /// 这里把三个判据原样报出来，Node 侧 / 人一眼能定位。
    ///
    /// - `paused`：`Game1.paused`（菜单 / 过场 / 失焦暂停都会置它）
    /// - `active`：`Game1.IsActive`（窗口有没有焦点）
    /// - `shouldTimePass`：游戏自己算的「现在该不该走时间」
    /// </summary>
    private static object? BuildTimeDiag()
    {
        if (!WorldState.IsWorldLoaded()) return null;
        return new
        {
            paused = Game1.paused,
            // 1.6 的 `IsActive` 在 `InstanceGame` 基类上、是实例属性，取静态实例的字段名不稳，这里不猜
            shouldTimePass = Game1.shouldTimePass(),
            tickInterval = Game1.gameTimeInterval,
            /*
             * 20261101：这项开着时，窗口一失焦 `Game1.Update` 整个提前 return——
             * 时间不走、角色不动、连我们的命令都执行不了（表现就是「一动手就停住」）。
             * mod 启动时会强制关掉（`ModEntry.ForceUnfocusedPlay`），这里报出来是为了
             * 万一被游戏设置里重新勾上，一眼能看出是它。
             */
            pauseWhenOutOfFocus = Game1.options?.pauseWhenOutOfFocus,
        };
    }

    /// <summary>
    /// 这张图的出口（踩上去就切图的那几格），最多 8 个。
    ///
    /// 20261101 加：她在农舍里出不了门，`goto` 又不会跨图——先得让她知道门在哪、通到哪。
    /// </summary>
    private static List<object> BuildExits()
    {
        var list = new List<object>();
        if (!WorldState.IsWorldLoaded()) return list;

        var location = Game1.player.currentLocation;
        if (location is null) return list;

        var seen = new HashSet<string>();
        foreach (var warp in location.warps)
        {
            if (warp is null || string.IsNullOrWhiteSpace(warp.TargetName)) continue;
            var key = $"{warp.TargetName}|{warp.X}|{warp.Y}";
            if (!seen.Add(key)) continue;

            list.Add(new { location = warp.TargetName, x = warp.X, y = warp.Y });
            if (list.Count >= 8) break;
        }
        return list;
    }

    /// <summary>挡着的是什么菜单（`null` = 没菜单）。只给类型名，语义留给 Node 解释。</summary>
    private static string? MenuName() => Game1.activeClickableMenu?.GetType().Name;

    private static object? BuildTime()
    {
        if (!WorldState.IsWorldLoaded()) return null;
        return new
        {
            year = Game1.year,
            season = SeasonName(Game1.currentSeason),
            day = Game1.dayOfMonth,
            clock = ClockText(Game1.timeOfDay),
        };
    }

    private static object? BuildPlayer()
    {
        if (!WorldState.IsWorldLoaded()) return null;
        var player = Game1.player;
        return new
        {
            name = player.Name,
            // NameOrUniqueName：多人 / 自定义农场也能对上
            location = player.currentLocation?.NameOrUniqueName ?? "",
            tileX = (int)player.Tile.X,
            tileY = (int)player.Tile.Y,
            stamina = (int)player.Stamina,
            maxStamina = player.MaxStamina,
            money = player.Money,
        };
    }

    /// <summary>
    /// 手里拿的是什么（20261101）。
    ///
    /// `use` 用的是**当前选中**的物品，但原先的状态里只有背包名列表、没有「选中哪格」，
    /// 她只能猜——于是出现「她说切到锄头了，窗口其实没动」（真机踩到）。
    /// 这里给 `slot`（0 起）+ `name`（空格是空串），让她看得见手里到底是什么。
    /// </summary>
    private static object? BuildHeld()
    {
        if (!WorldState.IsWorldLoaded()) return null;

        var player = Game1.player;
        var index = player.CurrentToolIndex;
        var item = index >= 0 && index < player.Items.Count ? player.Items[index] : null;
        return new { slot = index, name = item?.DisplayName ?? "" };
    }

    private List<object> BuildInventory()
    {
        var list = new List<object>();
        if (!WorldState.IsWorldLoaded()) return list;

        var slots = Game1.player.Items.Take(_config.MaxInventorySlots);
        foreach (var item in slots)
        {
            if (item is null) continue;
            list.Add(new { name = item.DisplayName, count = item.Stack, quality = item.Quality });
        }
        return list;
    }

    /// <summary>
    /// 附近值得动的东西（白名单：作物 / 耕地 / 机器 / 可交互物 / NPC）。
    ///
    /// 只给半径内的，而且**给的是事实**（可收获 / 在忙），不是「该不该动」的结论。
    ///
    /// **20261101 真机第二报**：她人在 (62,23)，列表里全是 50、51 一带的东西，脚边的耕地被挤进
    /// 「还有 N 样没列」。两个原因：① 按字典遍历顺序出（与远近无关）；② 凑够 40 条就提前
    /// `return`，后面扫到的地形根本没机会进来。现在**先收齐、按远近排、最后截断**。
    /// </summary>
    private List<object> BuildNearby()
    {
        var found = new List<(int Distance, object Entry)>();
        if (!WorldState.IsWorldLoaded()) return new List<object>();

        var player = Game1.player;
        var location = player.currentLocation;
        if (location is null) return new List<object>();

        var px = (int)player.Tile.X;
        var py = (int)player.Tile.Y;
        var radius = Math.Max(1, _config.NearbyRadius);

        // 切比雪夫距离 = 「走几格」，与她自己的判断口径一致（斜着也算 1 格）
        void Add(float fx, float fy, object entry)
        {
            var x = (int)fx;
            var y = (int)fy;
            var distance = Math.Max(Math.Abs(x - px), Math.Abs(y - py));
            if (distance > radius) return;
            found.Add((distance, entry));
        }

        // ① 放下来的东西：箱子 / 机器 / 其他可交互物
        try
        {
            foreach (var pair in location.objects.Pairs)
            {
                var pos = pair.Key;
                var obj = pair.Value;
                if (obj is null) continue;

                var kind = obj.bigCraftable.Value ? "machine" : "object";
                string? extra = null;
                if (obj.heldObject.Value is not null)
                {
                    // 机器里有东西 / 富兰克林式的「正在加工」
                    extra = obj.readyForHarvest.Value
                        ? $"好了：{obj.heldObject.Value.DisplayName}"
                        : $"在加工：{obj.heldObject.Value.DisplayName}";
                }

                Add(pos.X, pos.Y, new
                {
                    kind,
                    name = obj.DisplayName,
                    x = (int)pos.X,
                    y = (int)pos.Y,
                    extra,
                });
            }
        }
        catch (Exception ex)
        {
            _monitor.Log($"扫附近物体失败：{ex.Message}", LogLevel.Trace);
        }

        // ② 地里的东西：作物 + 已经锄好的空地
        //
        // 20261101：以前只报「有作物的 HoeDirt」，于是**锄完地状态里一点变化都没有**
        // （体力还因为 power 传 0 而不掉）→ 她以为锄头没生效，真机连着重锄四回。
        try
        {
            var soilCount = 0;
            foreach (var pair in location.terrainFeatures.Pairs)
            {
                var pos = pair.Key;
                if (pair.Value is not HoeDirt dirt) continue;

                if (dirt.crop is null)
                {
                    // 空耕地也算「值得知道的东西」，但别把整块田铺满状态（她自己会看附近）
                    if (soilCount >= MaxSoilEntries) continue;
                    soilCount++;
                    Add(pos.X, pos.Y, new
                    {
                        kind = "soil",
                        name = "耕地",
                        x = (int)pos.X,
                        y = (int)pos.Y,
                        extra = dirt.state.Value == 1 ? "浇过水" : "空的",
                    });
                    continue;
                }

                var ready = dirt.readyForHarvest();
                var phase = dirt.crop.currentPhase.Value;
                var total = Math.Max(1, dirt.crop.phaseDays.Count - 1);
                Add(pos.X, pos.Y, new
                {
                    kind = "crop",
                    name = CropName(dirt.crop),
                    x = (int)pos.X,
                    y = (int)pos.Y,
                    extra = ready ? "可收获" : $"生长中 {phase}/{total}",
                });
            }
        }
        catch (Exception ex)
        {
            _monitor.Log($"扫附近作物失败：{ex.Message}", LogLevel.Trace);
        }

        // ③ 人
        try
        {
            foreach (var character in location.characters)
            {
                if (character is not NPC npc) continue;

                Add(npc.Tile.X, npc.Tile.Y, new
                {
                    kind = "npc",
                    name = npc.Name,
                    x = (int)npc.Tile.X,
                    y = (int)npc.Tile.Y,
                    extra = npc.isMoving() ? "在忙" : null,
                });
            }
        }
        catch (Exception ex)
        {
            _monitor.Log($"扫附近 NPC 失败：{ex.Message}", LogLevel.Trace);
        }

        // 近的在前：脚下那一圈先给，远的往后排（截断时先丢远的）
        found.Sort((a, b) => a.Distance.CompareTo(b.Distance));

        var list = new List<object>();
        foreach (var item in found)
        {
            list.Add(item.Entry);
            if (list.Count >= MaxNearbyEntries) break; // 防爆：附近真挤满也就这么多了
        }
        return list;
    }

    /// <summary>
    /// 正在走过去（`null` = 没在走）。
    ///
    /// 只有**寻路控制器**在跑才算「在走」：`goto` 是异步的，她会边走边读状态，
    /// 不报出来就会把路过点当终点（真机：「设的 (54,18) 实际落在 (56,14)」）。
    /// </summary>
    private static object? BuildWalking()
    {
        if (!WorldState.IsWorldLoaded()) return null;

        var player = Game1.player;
        if (player?.controller is not PathFindController controller) return null;
        if (controller.pathToEndPoint is null || controller.pathToEndPoint.Count == 0) return null;

        return new
        {
            x = controller.endPoint.X,
            y = controller.endPoint.Y,
            steps = controller.pathToEndPoint.Count,
        };
    }

    /// <summary>
    /// 她**脚下那格**是什么（20261101）。
    ///
    /// 真机原话：「自己脚下那格是什么，看不到。我站着的地方有没有变成耕地、能不能种，全靠猜。」
    /// 只报事实：这格现在是什么、游戏说能不能锄、是不是已经是耕地、上面种着什么。
    /// </summary>
    private static object? BuildStanding()
    {
        if (!WorldState.IsWorldLoaded()) return null;

        var player = Game1.player;
        var location = player.currentLocation;
        if (location is null) return null;

        var tile = new Vector2((int)player.Tile.X, (int)player.Tile.Y);
        var tilled = false;
        var watered = false;
        string? crop = null;

        if (location.terrainFeatures.TryGetValue(tile, out var feature) && feature is HoeDirt dirt)
        {
            tilled = true;
            watered = dirt.state.Value == 1;
            if (dirt.crop is not null) crop = CropName(dirt.crop);
        }

        return new
        {
            x = (int)tile.X,
            y = (int)tile.Y,
            tile = TileInfo.Describe(location, tile),
            diggable = TileInfo.IsDiggable(location, tile),
            tilled,
            watered,
            crop,
        };
    }

    /// <summary>作物名：查得到就给真名，查不到给 `作物#id`（真机核对点）</summary>
    private static string CropName(Crop crop)
    {
        try
        {
            var item = ItemRegistry.Create($"(O){crop.indexOfHarvest.Value}");
            if (item is not null && !string.IsNullOrWhiteSpace(item.DisplayName))
                return item.DisplayName;
        }
        catch
        {
            // 查不到就算了，别为一个名字把整份状态搞坏
        }
        return $"作物#{crop.indexOfHarvest.Value}";
    }

    private static string SeasonName(string season) => season switch
    {
        "spring" => "春",
        "summer" => "夏",
        "fall" => "秋",
        "winter" => "冬",
        _ => season,
    };

    /// <summary>`820` → `08:20`（游戏内时钟是 `HHMM` 整数）</summary>
    private static string ClockText(int timeOfDay)
    {
        var hours = timeOfDay / 100;
        var minutes = timeOfDay % 100;
        return $"{hours:00}:{minutes:00}";
    }

    /// <summary>原子写：先 `.tmp` 再 replace（Node 可能正在读）</summary>
    private void WriteAtomic(string path, string text)
    {
        var tmp = path + ".tmp";
        try
        {
            File.WriteAllText(tmp, text, Utf8NoBom);
            if (File.Exists(path))
            {
                File.Replace(tmp, path, destinationBackupFileName: null);
            }
            else
            {
                File.Move(tmp, path);
            }
        }
        catch (IOException)
        {
            // 偶发占用（杀毒 / 索引服务）：退一步直接覆盖，宁可短暂非原子也别丢状态
            File.WriteAllText(path, text, Utf8NoBom);
            try { File.Delete(tmp); } catch { /* 删不掉也不影响 */ }
        }
    }
}

/// <summary>一条命令的执行回执（Node 按 id 取）</summary>
public sealed class ActionReceipt
{
    public int Id { get; set; }
    public bool Ok { get; set; }
    public string Detail { get; set; } = "";
}
