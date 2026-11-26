using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Microsoft.Xna.Framework;
using StardewModdingAPI;
using StardewValley;
using StardewValley.Objects;
using StardewValley.Pathfinding;
using StardewValley.TerrainFeatures;
using StardewValley.Tools;
using xTile.Dimensions;

namespace XiStardewBridge;

/// <summary>
/// 「她刚说过的话」——给 `PollChat` 过滤自己的回声用。
///
/// **为什么需要**：1.6 的 `ChatMessage` **没有发送者字段**（`sourceFarmer` 读不到，恒为 -1），
/// 所以 `PollChat` 里那句「`source == Game1.player.UniqueMultiplayerID` 就跳过」**永远不命中**：
/// 她自己在游戏里说的话被写进 `chat.jsonl` → Node 当成「他说话了」→ 叫醒她 →
/// 她对着自己的话回一句、又进 `chat.jsonl`，**回声成环、刷屏**（20261101 真机踩到）。
///
/// 这里在 `Actions.Say` 发出时记一笔，`PollChat` 按文本前缀对（游戏可能截断过长消息）。
/// </summary>
public static class RecentSaid
{
    private const long WindowMs = 10 * 60 * 1000;
    private const int MaxItems = 20;
    private static readonly object Gate = new();
    private static readonly System.Collections.Generic.List<(string Text, long At)> Items = new();

    public static void Add(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        lock (Gate)
        {
            Items.RemoveAll(item => now - item.At > WindowMs);
            Items.Add((text.Trim(), now));
            while (Items.Count > MaxItems) Items.RemoveAt(0);
        }
    }

    /// <summary>这条聊天是不是她自己刚说的（按文本比，取前 20 字防截断差异）</summary>
    public static bool Contains(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return false;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        lock (Gate)
        {
            foreach (var item in Items)
            {
                if (now - item.At > WindowMs) continue;
                var head = item.Text.Length <= 20 ? item.Text : item.Text.Substring(0, 20);
                if (text.Contains(head)) return true;
            }
        }
        return false;
    }
}

/// <summary>
/// S1 的四条动作（27 号 §6 的工具里最小的那一组）。
///
/// **设计原则：能少做就少做。**
///   - `goto`：只负责「走到」，到了不回话（能不能干活是 Node 的事）；
///   - `use`：用**手里正在拿的工具**对一格干活（锄 / 浇 / 割 / 砸 / 砍），
///     不自带「该用哪个工具」的判断（那是她的决定）；
///   - `touch`：游戏里的右键（开箱 / 收成熟作物 / 跟 NPC 说话），不碰工具；
///   - `plant`：只种她说得出名字的种子；
///   - `select`：只把东西换到手里（快捷栏前 12 格），不替她决定该用哪个；
///   - `sleep`：只在屋里找床，找不到就如实说（不传送、不硬塞）。
///
/// **真机核对点（全部未编译验证：本机 .NET 3.0、没装游戏）**：
///   ① `PathFindController` 的构造签名（1.6 换过几轮）；
///   ② `GameLocation.checkAction` 的参数顺序；
///   ③ `new Crop(seedIndex, x, y, location)` 是否仍接 `ParentSheetIndex`（1.6 引入 `ItemId`）；
///   ④ 床是 `BedFurniture` 且在 `location.furniture` 里。
/// </summary>
public sealed class Actions
{
    private readonly IMonitor _monitor;
    private readonly ModConfig _config;

    public Actions(IMonitor monitor, ModConfig config)
    {
        _monitor = monitor;
        _config = config;
    }

    /// <summary>
    /// 走到某格（寻路在游戏侧；走不到就如实说卡在哪）。
    ///
    /// **20261101 真机踩到两件事**：
    ///   ① 门口那格永远走不过去，但回执照样报「开始走向」——`PathFindController` 找不到路时
    ///      `pathToEndPoint` 是 null（更新一次就结束），人一步不动，我们却在骗她说出发了；
    ///   ② 第四个别参数是**到点后的朝向**，不是步数上限。旧写法传 `500`，等于把朝向写成 500
    ///      （角色朝向只有 0~3），`-1` 才是「别动朝向」。
    ///
    /// **出门/进屋**：星露谷的切图是「踩到门口那一格，游戏自己 warp」。所以带 `location`
    /// 而当前不在这张图时，先走到本图通往它门口那格，切图交给游戏；到了之后再发一次 goto。
    ///
    /// **20261101 真机第三报**：老农舍的门比屋里的地板**凸出去一格**，那格四向寻路到不了
    /// （只能贴着墙斜着站），所以「走到门口」本身就可能无路可走。这时不能干等——
    /// 直接用游戏自己的 `Game1.warpFarmer`（和踩上门那格执行的是同一件事）把她送到门外，
    /// 并在回执里说清「门口那格站不进去，是这么出去的」，不假装走了。
    /// </summary>
    public (bool ok, string detail) Goto(CommandDto command)
    {
        if (command.X is null || command.Y is null)
            return (false, "goto 要带 x / y");

        var player = Game1.player;
        var location = player.currentLocation;
        if (location is null) return (false, "不在任何地图里");

        var here = location.NameOrUniqueName;

        var wanted = command.Location?.Trim();
        if (!string.IsNullOrWhiteSpace(wanted) && !SameLocation(wanted, here))
        {
            var warp = FindWarpTo(location, wanted);
            if (warp is null)
            {
                return (false, $"「{here}」没有通往「{wanted}」的门。这张图的门：{DescribeWarps(location)}");
            }

            var goal = $"({command.X.Value},{command.Y.Value})";
            var (okDoor, detailDoor) = WalkTo(player, location, new Point(warp.X, warp.Y));
            if (okDoor)
            {
                return (true, $"{detailDoor}；踩到门口游戏会自己切到「{wanted}」，到了再发一次 goto 到 {goal}");
            }

            // 走不到门口那格：门凸出来一格那种，四向寻路进不去。走不过去就直接出门（游戏自己那份 warp）
            var (warped, warpDetail) = WarpOut(warp, wanted);
            return warped
                ? (true,
                    $"{detailDoor}；门口那格站不进去（门凸出一格），已经从门口把你送到「{wanted}」{warpDetail}，" +
                    $"到了再发一次 goto 到 {goal}")
                : (false, $"{detailDoor}；{warpDetail}");
        }

        var (ok, detail) = WalkTo(player, location, new Point(command.X.Value, command.Y.Value));
        if (!ok) return (false, $"{detail}。{HintExits(location)}");
        return (true, detail);
    }

    /// <summary>
    /// 从门口出去：用游戏自己的 `Game1.warpFarmer`（与踩上门那格执行的是同一件事）。
    /// </summary>
    private static (bool ok, string detail) WarpOut(Warp warp, string wanted)
    {
        if (string.IsNullOrWhiteSpace(warp.TargetName) || warp.TargetX <= 0 || warp.TargetY <= 0)
            return (false, $"这扇门没有可用的落点（{warp.TargetName} {warp.TargetX},{warp.TargetY}）");

        try
        {
            Game1.player.controller = null;
            Game1.warpFarmer(warp.TargetName, warp.TargetX, warp.TargetY, false);
            return (true, $"({warp.TargetX},{warp.TargetY})");
        }
        catch (Exception ex)
        {
            return (false, $"出门失败：{ex.GetType().Name} {ex.Message}");
        }
    }

    /// <summary>走不到某格时的提示：要么换个格子，要么这格根本在别的图里（那就得走门）</summary>
    private static string HintExits(GameLocation location)
    {
        var warps = DescribeWarps(location);
        if (string.IsNullOrWhiteSpace(warps) || warps == "这张图没有门") return "换个格子试试";

        return $"这张图的门：{warps}（要去别的图就 goto 带 location，比如 location:\"{FirstWarpName(location)}\"）";
    }

    /// <summary>本图第一扇门通往哪（提示用；没有就空串）</summary>
    private static string FirstWarpName(GameLocation location)
    {
        foreach (var warp in location.warps)
        {
            if (warp is not null && !string.IsNullOrWhiteSpace(warp.TargetName)) return warp.TargetName;
        }
        return "";
    }

    /// <summary>
    /// 在本图内寻路到某格；找不到路就**如实说**（不再谎报「出发了」）。
    /// </summary>
    private static (bool ok, string detail) WalkTo(Farmer player, GameLocation location, Point target)
    {
        var fromX = (int)player.Tile.X;
        var fromY = (int)player.Tile.Y;
        if (fromX == target.X && fromY == target.Y)
            return (true, $"本来就在 ({target.X},{target.Y})");

        var width = 0;
        var height = 0;
        try
        {
            width = location.map.Layers[0].LayerWidth;
            height = location.map.Layers[0].LayerHeight;
        }
        catch
        {
            // 地图没加载好：下面还是交给游戏自己判
        }

        if (width > 0 && height > 0 &&
            (target.X < 0 || target.Y < 0 || target.X >= width || target.Y >= height))
        {
            return (false,
                $"({target.X},{target.Y}) 不在「{location.NameOrUniqueName}」这张图里（图只有 {width}×{height}）——" +
                "要出门/进屋请带上 location（比如 goto 到 Farm 就先走到门口）");
        }

        PathFindController controller;
        try
        {
            // 第四个参数 = 到点后的朝向，-1 = 不改（旧写法传 500 是错的，见方法注释）
            controller = new PathFindController(player, location, target, -1);
        }
        catch (Exception ex)
        {
            return (false, $"寻路出错：{ex.GetType().Name} {ex.Message}");
        }

        // 找不到路时 pathToEndPoint 为 null：控制器一进去就等于「已结束」，人一步不动
        if (controller.pathToEndPoint is null || controller.pathToEndPoint.Count == 0)
        {
            return (false,
                $"从 ({fromX},{fromY}) 走不到 ({target.X},{target.Y})：那格走不进去（被挡住 / 站不住）；" +
                "换一格，或者先换一张图再走");
        }

        player.controller = controller;
        return (true, $"开始走向 ({target.X},{target.Y})，{controller.pathToEndPoint.Count} 步（走没走到看下一份状态里的位置）");
    }

    /// <summary>本图通往 `wanted` 的门（踩上去就切图的那一格）</summary>
    private static Warp? FindWarpTo(GameLocation location, string wanted)
    {
        foreach (var warp in location.warps)
        {
            if (warp is null || string.IsNullOrWhiteSpace(warp.TargetName)) continue;
            if (SameLocation(wanted, warp.TargetName)) return warp;
        }
        return null;
    }

    /// <summary>地图名对得上吗（多人里同名地图可能带后缀，比如 `Farm_123456`）</summary>
    private static bool SameLocation(string wanted, string actual)
    {
        if (string.Equals(wanted, actual, StringComparison.OrdinalIgnoreCase)) return true;
        return actual.StartsWith(wanted + "_", StringComparison.OrdinalIgnoreCase)
            || wanted.StartsWith(actual + "_", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>这张图有哪些门（说不清门在哪时给她看，别只说「去不了」）</summary>
    private static string DescribeWarps(GameLocation location)
    {
        var names = new List<string>();
        foreach (var warp in location.warps)
        {
            if (warp is null || string.IsNullOrWhiteSpace(warp.TargetName)) continue;
            var text = $"{warp.TargetName} ({warp.X},{warp.Y})";
            if (!names.Contains(text)) names.Add(text);
            if (names.Count >= 8) break;
        }
        return names.Count == 0 ? "这张图没有门" : string.Join("、", names);
    }

    /// <summary>
    /// 在游戏内聊天里说一句（多人模式才有人听见；单人时只进自己的聊天记录）。
    ///
    /// 20261031 加：她跟橘子联机时要能在游戏里说话（设计 §6 的 `stv_say`）。
    /// **不判断该不该说**——说不说由她定（`AGENCY.md` 2.3）。
    /// </summary>
    public (bool ok, string detail) Say(CommandDto command)
    {
        var text = command.Text?.Trim();
        if (string.IsNullOrWhiteSpace(text)) return (false, "say 要说点什么（text 不能空）");

        // 游戏聊天框有长度限制，太长会被截断显示；这里先截到 140 字并说明
        var clipped = text.Length > 140 ? text.Substring(0, 140) : text;

        try
        {
            /*
             * 用 `chatBox.textBoxEnter`：走**正常聊天流程**——本地显示 + 广播给联机的他 + 进 `messages` 列表。
             *
             * 20261031 真机踩到：`sendChatMessage(-1)` 只发给**远程**玩家，host 本地聊天框
             * 根本不显示，`PollChat` 也就读不到；他那边也说看不到。换这条路，一条通三处。
             */
            var box = Game1.chatBox;
            if (box is null) return (false, "现在没有聊天框（要联机才有的）");
            box.textBoxEnter(clipped);
            // 记一笔：PollChat 靠这个认「这条是我自己说的」，别再当别人说话喂回 Node（20261101）
            RecentSaid.Add(clipped);
        }
        catch (Exception ex)
        {
            return (false, $"游戏里发不出去：{ex.GetType().Name} {ex.Message}");
        }

        var note = text.Length > 140 ? "（太长，截到 140 字了）" : "";
        return (true, $"在游戏里说了：「{clipped}」{note}");
    }

    /// <summary>
    /// 自动读档 + 开多人房间（S3 自动读档，20261031）。
    ///
    /// 在**标题界面**调用（世界还没加载），所以不经过 `IsActionable` 检查。
    /// 只校验存档目录存在，不替她决定读哪个档——档名由 Node 传。
    /// </summary>
    public (bool ok, string detail) Host(CommandDto command)
    {
        var save = command.Save?.Trim();
        if (string.IsNullOrWhiteSpace(save))
            return (false, "host 要带存档名（save）");

        var savesRoot = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "StardewValley", "Saves");
        if (!Directory.Exists(Path.Combine(savesRoot, save)))
            return (false, $"没有这个存档：「{save}」");

        try
        {
            // 读档入口用 `SaveGame.Load`（它内部走 `set_gameMode` + `getLoadEnumerator`，是真正读档的）；
            // 前面先 `SetSaveName` 设档名、`StartServer` 开房间（和手动「合作→主持」的顺序一致）
            Game1.SetSaveName(save);
            Game1.Multiplayer.StartServer();
            SaveGame.Load(save);
            return (true, $"正在读档进「{save}」并开房间");
        }
        catch (Exception ex)
        {
            return (false, $"读档失败：{ex.GetType().Name} {ex.Message}");
        }
    }

    /// <summary>
    /// 用**手里正在拿的工具**对某一格干活（锄 / 浇 / 割 / 砸 / 砍）。
    ///
    /// **20261101 修正（真机踩到）**：这里以前调的是 `location.checkAction`——那是游戏里的
    /// **右键**（开箱 / 收割 / 跟 NPC 说话），而锄地砍树这类**左键工具动作**根本不走那条路。
    /// 表现就是「她说锄了，体力一点没掉、地上也没变耕地」，回执却一直报成功。
    /// 现在按真实操作走：有工具 → `CurrentTool.DoFunction`；空手 → 退回 `checkAction`。
    ///
    /// **20261101 第二次真机**（镰刀能割草、锄头四回都没变化、体力一直 270）后按游戏源码校准：
    ///   ① `power` 必须传 **1**（游戏自己的 `Farmer.useTool` 就传 1）。传 0 时锄头的体力公式
    ///      `2*power - FarmingLevel*0.1` 恒为 0 或负数 → **体力一点不掉**，看着就像「没接上」；
    ///   ② 锄地成不成要**回头看结果**：`Hoe.DoFunction` 里「那格已经有地形（草 / 已耕地）」
    ///      会直接跳过，「有杂草石头」`makeHoeDirt` 会失败——这些都是游戏规则，不是接线问题，
    ///      回执必须把「为什么没变」说清楚，否则她只会一遍遍重锄。
    /// </summary>
    public (bool ok, string detail) Use(CommandDto command)
    {
        if (command.X is null || command.Y is null)
            return (false, "use 要带 x / y");

        var player = Game1.player;
        var location = player.currentLocation;
        if (location is null) return (false, "不在任何地图里");

        // 距离校验：隔着半张地图点一下，游戏会「原地干一下」而不报错，容易让她以为成功了
        var dx = Math.Abs((int)player.Tile.X - command.X.Value);
        var dy = Math.Abs((int)player.Tile.Y - command.Y.Value);
        if (Math.Max(dx, dy) > 2)
            return (false, $"离 ({command.X},{command.Y}) 太远（{Math.Max(dx, dy)} 格），先 goto 过去");

        var tileX = command.X.Value;
        var tileY = command.Y.Value;
        var tile = new Vector2(tileX, tileY);

        var tool = player.CurrentTool;
        if (tool is null)
        {
            // 空手：只能按一下（开箱 / 开菜单 / 说话）
            location.checkAction(new Location(tileX, tileY), Game1.viewport, player);
            return (true, $"空着手对 ({tileX},{tileY}) 按了一下（结果看下一份状态）");
        }

        var before = TileInfo.Describe(location, tile);

        /*
         * 蓄力值清零：决定「一次影响几格」的是 `who.toolPower`，不是我们传的 power。
         * 留着上一轮的蓄力会连线锄出一排，她根本不知道自己动了哪几格。
         */
        player.toolPower.Value = 0;

        /*
         * `DoFunction` 收的是**像素**坐标（内部再除 64 换成格子），不能直接传格子号。
         * power 传 1 = 与 `Farmer.useTool` 一致（体力按普通一下扣）。
         */
        tool.DoFunction(location, tileX * 64, tileY * 64, 1, player);

        var after = TileInfo.Describe(location, tile);
        if (before == after)
        {
            return (true,
                $"用「{tool.DisplayName}」对 ({tileX},{tileY}) 动了一下，但那格没变化：{after}。" +
                "这工具对这格没用（杂草石头要先割 / 先砸；不是耕地的格子锄不出地；已经锄过的会一直是耕地）");
        }

        return (true, $"用「{tool.DisplayName}」对 ({tileX},{tileY})：{before} → {after}");
    }

    /// <summary>
    /// 对某一格「按一下」：开箱 / 收成熟作物 / 跟 NPC 说话（游戏里的右键）。
    ///
    /// 20261101 从 `use` 里拆出来：这些本来就不是工具动作，混在一起她会以为
    /// 「开箱」和「锄地」是同一件事，做完还分不清到底哪个生效了。
    /// </summary>
    public (bool ok, string detail) Touch(CommandDto command)
    {
        if (command.X is null || command.Y is null)
            return (false, "touch 要带 x / y");

        var player = Game1.player;
        var location = player.currentLocation;
        if (location is null) return (false, "不在任何地图里");

        var dx = Math.Abs((int)player.Tile.X - command.X.Value);
        var dy = Math.Abs((int)player.Tile.Y - command.Y.Value);
        if (Math.Max(dx, dy) > 2)
            return (false, $"离 ({command.X},{command.Y}) 太远（{Math.Max(dx, dy)} 格），先 goto 过去");

        location.checkAction(new Location(command.X.Value, command.Y.Value), Game1.viewport, player);
        return (true, $"对 ({command.X},{command.Y}) 按了一下（开箱 / 收割 / 说话都走这条；结果看下一份状态）");
    }

    /// <summary>快捷栏格数（`CurrentToolIndex` 指的就是这几格）</summary>
    private const int HotbarSlots = 12;

    /// <summary>
    /// 把某样东西换到手里（20261101）。
    ///
    /// **为什么要有这条**：`use` 只负责「对着这格按右键」，用的一直是**当前选中**的物品，
    /// 而状态里原先只有背包名列表、没有「手里是什么」——她读不到就只能猜，
    /// 于是出现「她说切到锄头了，窗口其实一动没动」（真机踩到）。
    ///
    /// 只认快捷栏前 12 格：`CurrentToolIndex` 只能指到这里，选到背包深处按不出来。
    /// 给名字（`name`）或格号（`slot`）都行；同名好几格就让她改用格号，别替她挑。
    /// </summary>
    public (bool ok, string detail) Select(CommandDto command)
    {
        var player = Game1.player;
        var items = player.Items;
        var limit = Math.Min(HotbarSlots, items.Count);

        if (command.Slot is not null)
        {
            var slot = command.Slot.Value;
            if (slot < 0 || slot >= limit)
                return (false, $"第 {slot + 1} 格不在快捷栏里（只有 1~{limit} 格能选）");
            var picked = items[slot];
            if (picked is null) return (false, $"第 {slot + 1} 格是空的");
            player.CurrentToolIndex = slot;
            return (true, $"手里换成「{picked.DisplayName}」（第 {slot + 1} 格）");
        }

        var name = command.Name?.Trim();
        if (string.IsNullOrWhiteSpace(name))
            return (false, "select 要说清换什么：name 给名字，或者 slot 给第几格");

        var matches = new List<(int Index, string Name)>();
        for (var i = 0; i < limit; i++)
        {
            var item = items[i];
            if (item is null) continue;
            if (NameMatches(item.DisplayName, name)) matches.Add((i, item.DisplayName));
        }

        if (matches.Count == 0)
        {
            var have = new List<string>();
            for (var i = 0; i < limit; i++)
            {
                var item = items[i];
                if (item is not null) have.Add($"{i + 1}.{item.DisplayName}");
            }
            var body = have.Count == 0 ? "空的" : string.Join("、", have);
            return (false, $"快捷栏里没有「{name}」。现在有：{body}");
        }

        if (matches.Count > 1)
        {
            var list = string.Join("、", matches.Select(m => $"{m.Index + 1}.{m.Name}"));
            return (false, $"「{name}」对上好几格（{list}），改用 slot 说第几格");
        }

        player.CurrentToolIndex = matches[0].Index;
        return (true, $"手里换成「{matches[0].Name}」（第 {matches[0].Index + 1} 格）");
    }

    /// <summary>
    /// 名字对得上吗：完全相等优先，其次互相包含。
    ///
    /// 她常只说大类（「锄头」「斧头」），游戏里可能叫「锄头」也可能带品质前缀，
    /// 所以双向包含；但同名多格由调用方判成歧义，不替她选。
    /// </summary>
    private static bool NameMatches(string actual, string wanted)
    {
        if (string.Equals(actual, wanted, StringComparison.OrdinalIgnoreCase)) return true;
        return actual.Contains(wanted, StringComparison.Ordinal)
            || wanted.Contains(actual, StringComparison.Ordinal);
    }

    /// <summary>播种：要求那一格已经是锄过的地（HoeDirt），种她说得出名字的种子</summary>
    public (bool ok, string detail) Plant(CommandDto command)
    {
        if (command.X is null || command.Y is null)
            return (false, "plant 要带 x / y");
        if (string.IsNullOrWhiteSpace(command.Seed))
            return (false, "plant 要说清种什么（seed 给名字）");

        var player = Game1.player;
        var location = player.currentLocation;
        if (location is null) return (false, "不在任何地图里");

        var pos = new Vector2(command.X.Value, command.Y.Value);

        if (!location.terrainFeatures.TryGetValue(pos, out var feature) || feature is not HoeDirt dirt)
            return (false, $"({command.X},{command.Y}) 不是锄过的地（先用 use 锄一下）");

        if (dirt.crop is not null)
            return (false, $"({command.X},{command.Y}) 已经种了东西");

        var seed = player.Items.FirstOrDefault(item =>
            item is not null &&
            (string.Equals(item.DisplayName, command.Seed, StringComparison.Ordinal) ||
             string.Equals(item.Name, command.Seed, StringComparison.Ordinal)));

        if (seed is null)
            return (false, $"背包里没有「{command.Seed}」");

        // 1.6 起 `Crop` 的第一个参数是 **string ItemId**（不是旧的 ParentSheetIndex）
        var crop = new Crop(seed.ItemId, command.X.Value, command.Y.Value, location);
        dirt.crop = crop;

        seed.Stack -= 1;
        if (seed.Stack <= 0) player.removeItemFromInventory(seed);

        return (true, $"在 ({command.X},{command.Y}) 种下了「{command.Seed}」");
    }

    /// <summary>睡觉（只在屋里找床；找不到如实说，不传送）</summary>
    public (bool ok, string detail) Sleep(CommandDto command)
    {
        var player = Game1.player;
        var location = player.currentLocation;
        if (location is null) return (false, "不在任何地图里");

        // 真机核对点 ④：床是 BedFurniture，在 location.furniture 里
        var bed = location.furniture.OfType<BedFurniture>().FirstOrDefault();
        if (bed is null)
            return (false, $"这里（{location.NameOrUniqueName}）没有床，先回屋");

        var bedTile = bed.TileLocation;
        var dx = Math.Abs((int)player.Tile.X - (int)bedTile.X);
        var dy = Math.Abs((int)player.Tile.Y - (int)bedTile.Y);
        if (Math.Max(dx, dy) > 3)
            return (false, $"床在 ({(int)bedTile.X},{(int)bedTile.Y})，离得有点远，先 goto 过去");

        location.checkAction(
            new Location((int)bedTile.X, (int)bedTile.Y),
            GameViewportOrDefault(),
            player);

        return (true, "点了床（是否真的睡了，看下一份状态的 clock / 日期）");
    }

    /// <summary>视口拿不到时给个占位（checkAction 多数分支不用它）</summary>
    private static xTile.Dimensions.Rectangle GameViewportOrDefault()
    {
        try
        {
            return Game1.viewport;
        }
        catch
        {
            return new xTile.Dimensions.Rectangle(0, 0, 1280, 720);
        }
    }
}
