using System;
using System.IO;
using System.Text;
using System.Text.Json;
using StardewModdingAPI;
using StardewModdingAPI.Events;
using StardewValley;

namespace XiStardewBridge;

/// <summary>
/// 星露谷桥 mod 入口（27 号 S1）
///
/// 只做两件周期性的事：
///   ① 每 `StateIntervalMs`（200ms）写一次状态（state.json + state.seq）；
///   ② 每 `CommandIntervalMs`（150ms）看一眼 command.txt，有命令就执行并写回执。
///
/// **它不懂「汐想干什么」**：不判断该不该玩、不决定种什么。动作语义全在命令里，
/// 决策权在 Node 侧的主 agent（`AGENCY.md` 2.3）。
///
/// 节流用**游戏内时间**（`Game1.currentGameTime`）而不是真实时间：
/// 游戏暂停（失焦 / 菜单）时时间不涨 → 不写状态 → Node 那边心跳判超时，正好是设计要的
/// （设计第 12 条：必须关掉「游戏窗口未激活时暂停」，否则后台自己玩直接废掉）。
/// </summary>
public sealed class ModEntry : Mod
{
    private ModConfig Config = null!;
    private BridgePaths Paths = null!;
    private StateWriter Writer = null!;
    private CommandReader Reader = null!;

    private double lastStateAtMs;
    private double lastCommandAtMs;
    private bool warnedFallback;

    public override void Entry(IModHelper helper)
    {
        Config = helper.ReadConfig<ModConfig>();

        if (!Config.Enabled)
        {
            Monitor.Log("已关闭（config.json 里 Enabled=false）：不写状态、不接命令", LogLevel.Info);
            return;
        }

        /*
         * 桥目录**只认** Node 启动游戏时注入的 `STV_BRIDGE_DIR`：
         * 没有它 = 这个进程不是机器人拉起来的（橘子自己双击开的窗），不参与桥。
         *
         * 20261101 真机踩到：同机双开时，橘子那窗停在标题界面 → `IsWorldLoaded()` 为 false
         * → 旧判据 `IsFarmhand()` 认不出来 → 它照样每 200ms 写 `inGame:false` 盖掉 host 的真状态，
         * 还抢走 `command.txt` 回一句「还没读档进农场」。改成看环境变量后与游戏界面无关。
         */
        var paths = BridgePaths.TryCreate(helper.DirectoryPath, Config, out var bridgeOffReason);
        if (paths is null)
        {
            Monitor.Log($"桥已停用：{bridgeOffReason}", LogLevel.Info);
            return;
        }

        Paths = paths;
        Monitor.Log($"桥目录（STV_BRIDGE_DIR 注入）：{Paths.Dir}", LogLevel.Info);
        if (!string.IsNullOrWhiteSpace(Config.BridgeDir))
        {
            Monitor.Log(
                $"config.json 的 BridgeDir 已废弃、本次未使用（填的是 {Config.BridgeDir}）。" +
                "留空即可：桥目录只认 STV_BRIDGE_DIR（机器人启动游戏时注入）。",
                LogLevel.Warn);
        }

        Writer = new StateWriter(Paths, Monitor, Config);
        Reader = new CommandReader(Paths, Monitor, Config, Writer);

        helper.Events.GameLoop.UpdateTicked += OnUpdateTicked;
        helper.Events.GameLoop.SaveLoaded += OnSaveLoaded;
        helper.Events.GameLoop.ReturnedToTitle += OnReturnedToTitle;
        helper.Events.GameLoop.GameLaunched += OnGameLaunched;

        Monitor.Log(
            $"已就绪：每 {Config.StateIntervalMs}ms 写状态 / 每 {Config.CommandIntervalMs}ms 看命令，" +
            $"附近 {Config.NearbyRadius} 格、背包最多 {Config.MaxInventorySlots} 格",
            LogLevel.Info);
    }

    private void OnSaveLoaded(object? sender, SaveLoadedEventArgs e)
    {
        // 客户端不碰桥：连 seq 归零也别做（否则会把 host 正在写的 seq 打乱）
        if (IsFarmhand())
        {
            Monitor.Log("本实例是客户端（farmhand），不参与桥：不写状态、不执行命令", LogLevel.Info);
            return;
        }

        // 新档：seq 从 0 重新开始，并把「上一局残留的 lastAction」清掉（Node 会按 id 对回执）
        Writer.ResetSeq();
        Monitor.Log("读档完成，seq 归零", LogLevel.Trace);
    }

    /// <summary>读档 / 启动后再确认一次后台可玩（选项可能刚被加载出来）</summary>
    private void OnGameLaunched(object? sender, GameLaunchedEventArgs e) => ForceUnfocusedPlay();

    /// <summary>
    /// 关掉「游戏窗口未激活时暂停」——**这是后台自己玩的前提**（设计第 12 条）。
    ///
    /// **为什么必须由 mod 关**（20261101 真机踩到，连着两次「一动手就停住」）：
    /// 游戏的 `Game1.Update` 里有这么一句——
    /// `if ((paused || (!IsActiveNoOverlay && Program.releaseBuild)) && (options == null || options.pauseWhenOutOfFocus || paused) && multiplayerMode == 0) { UpdateChatBox(); return; }`
    /// 窗口一失焦就**整个提前 return**：时间不走、角色不动、我们的命令写了也没人执行。
    /// 橘子那台机器上这个选项默认是**勾着**的，靠人去设置里点太容易漏（已经漏过两次），
    /// 所以这里直接改 `Game1.options.pauseWhenOutOfFocus`（和设置里那个勾选框是同一个字段）。
    ///
    /// 每次 tick 都查一遍（只是读一个 bool）：设置界面里被重新勾上也能立刻纠正回来。
    /// </summary>
    private void ForceUnfocusedPlay()
    {
        try
        {
            var options = Game1.options;
            if (options is null || !options.pauseWhenOutOfFocus) return;

            options.pauseWhenOutOfFocus = false;
            Monitor.Log(
                "已关掉「游戏窗口未激活时暂停」：不关的话窗口一失焦整个 Update 就 return，" +
                "时间不走、命令也不执行（表现为「一动手就停住」）",
                LogLevel.Info);
        }
        catch (Exception ex)
        {
            // 改不了也不能把游戏搞崩：状态里的 timeDiag.pauseWhenOutOfFocus 会如实报出来
            Monitor.Log($"关「失焦暂停」失败：{ex.GetType().Name} {ex.Message}", LogLevel.Warn);
        }
    }

    private void OnReturnedToTitle(object? sender, ReturnedToTitleEventArgs e)
    {
        if (IsFarmhand()) return;

        // 回标题：写一份 inGame=false，让 Node 知道「这一局结束了」而不是「卡住了」
        try
        {
            Writer.WriteNotInGame();
        }
        catch (Exception ex)
        {
            Monitor.Log($"回标题时写状态失败：{ex.Message}", LogLevel.Warn);
        }
    }

    /// <summary>
    /// 这个实例是不是「客户端」（多人里的 farmhand）——它**不参与桥**。
    ///
    /// **20261031 真机踩到**：同机双开时两个实例都往同一个 `state.json` 写，
    /// seq 忽大忽小（309 → 35 → 316），Node 读到的正文随机是 host 还是 client，
    /// 命令也可能被客户端执行。设计 §3.3 早就写了「客户端降级成占位」，这次补上。
    ///
    /// 判据用 `Context.IsMainPlayer`（单人 = true、host = true、farmhand = false）。
    /// 标题界面时 `IsWorldReady` 为 false，照常走（只写 inGame=false）。
    /// </summary>
    private static bool IsFarmhand() => WorldState.IsWorldLoaded() && !Context.IsMainPlayer;

    /// <summary>上一次处理到的聊天消息对象（游标；比计数可靠，见 PollChat）</summary>
    private object? _lastChatMessage;

    /// <summary>上一个 tick 所在地图（用来认「刚换过图」）</summary>
    private string _lastLocation = "";

    /// <summary>
    /// 换地图时把寻路控制器丢掉（20261101）。
    ///
    /// **游戏自己的坑**：`PathFindController.update()` 里有这么一段——
    /// `if (!NPCSchedule &amp;&amp; !isPlayerPresent() &amp;&amp; endPoint.X &gt; 0 &amp;&amp; endPoint.Y &gt; 0) { character.Position = endPoint * 64 - (0,32); return true; }`
    /// 而控制器的 `location` 是**换图前那张图**；一 warp 过去，那张图就没有 farmer 了 →
    /// 下一个 tick 它会**把角色瞬移到旧图的目标格坐标**（新手图里人直接飞到角落）。
    /// 表现就是「跨过地图之后人落在莫名其妙的位置」。
    ///
    /// 所以每次换图（踩门 / 我们代的 warp）都把控制器清掉：宁可停在原地，也不要被瞬移走。
    /// </summary>
    private void DropControllerOnWarp()
    {
        try
        {
            if (!WorldState.IsWorldLoaded()) return;
            var here = Game1.player.currentLocation?.NameOrUniqueName ?? "";
            if (here.Length == 0) return;

            if (_lastLocation.Length > 0 && !string.Equals(_lastLocation, here, StringComparison.Ordinal))
            {
                if (Game1.player.controller is not null)
                {
                    Game1.player.controller = null;
                    Monitor.Log($"换地图（{_lastLocation} → {here}）：已丢掉寻路控制器（不然它会把人瞬移回旧图坐标）", LogLevel.Trace);
                }
            }
            _lastLocation = here;
        }
        catch (Exception ex)
        {
            Monitor.Log($"换图检查失败：{ex.Message}", LogLevel.Trace);
        }
    }

    /// <summary>
    /// 从一条 `ChatMessage` 里拼出纯文本。
    ///
    /// 1.6 里 `ChatMessage.message` 是 **`List<ChatSnippet>`**（不是 string）——
    /// 每条消息由多个片段拼成（说话人名是一个片段、正文是另一个），所以要遍历拼。
    /// </summary>
    private static string? ReadChatText(object chatMessage)
    {
        var raw = ReadMember(chatMessage, "message");
        if (raw is string text) return text;
        if (raw is System.Collections.IEnumerable list)
        {
            var parts = new System.Collections.Generic.List<string>();
            foreach (var snippet in list)
            {
                if (snippet is null) continue;
                var part = ReadMember(snippet, "message", "text", "Message", "Text") as string;
                if (!string.IsNullOrWhiteSpace(part)) parts.Add(part);
            }
            return parts.Count > 0 ? string.Join("", parts) : null;
        }
        return null;
    }

    /// <summary>反射读成员（字段或属性都试；`ChatMessage` 的成员名在 1.6 里没有公开文档）</summary>
    private static object? ReadMember(object target, params string[] names)
    {
        var type = target.GetType();
        foreach (var name in names)
        {
            var field = type.GetField(name, System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance);
            if (field is not null) return field.GetValue(target);
            var property = type.GetProperty(name, System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance);
            if (property is not null) return property.GetValue(target);
        }
        return null;
    }

    /// <summary>
    /// 轮询游戏内聊天框（**SMAPI 4.x 没有聊天事件**，只能读 `Game1.chatBox.messages`）。
    ///
    /// 每个 tick 调一次（`OnUpdateTicked` 里已经节流过），只处理**新增**的那几条：
    /// 用「上一条处理过的消息对象」当游标；框被重建 / 清空就丢掉这一段（**不重抄**，
    /// 否则旧话会被当新消息反复推给 Node，形成回声刷屏——20261101 真机踩到）。
    /// 单人游戏 `chatBox` 为 null，直接跳过。
    ///
    /// **只管记，不管判断**：要不要回应、回什么全在 Node 侧。
    /// </summary>
    private void PollChat()
    {
        try
        {
            var box = Game1.chatBox;
            if (box is null) return;
            var messages = box.messages;
            if (messages is null) return;

            /*
             * 游标用「上一条处理过的消息对象」，不用计数。
             *
             * **20261101 真机踩到**：旧写法 `if (messages.Count < _lastChatCount) _lastChatCount = 0;`
             * ——聊天框行数一变少（滚动裁剪 / 清空）就把**整框**从 0 重抄一遍，每行 `at` 换成新时间戳
             * → Node 每次都当新消息 → 反复唤醒她 → 她回一句又进 `chat.jsonl`，**同一句被无限往回顶**。
             * 现在：接着上次那条往后读；找不到（框被重建）就**丢掉这一段**——宁可漏，不要重。
             */
            var start = 0;
            if (_lastChatMessage is not null)
            {
                var lastIndex = -1;
                for (var i = messages.Count - 1; i >= 0; i--)
                {
                    if (ReferenceEquals(messages[i], _lastChatMessage))
                    {
                        lastIndex = i;
                        break;
                    }
                }

                if (lastIndex < 0)
                {
                    Monitor.Log("聊天框被重建 / 清空：这一段不补记（防重抄刷屏）", LogLevel.Trace);
                    _lastChatMessage = messages.Count > 0 ? messages[messages.Count - 1] : null;
                    return;
                }

                start = lastIndex + 1;
            }

            var me = Game1.player;
            for (var index = start; index < messages.Count; index++)
            {
                var message = messages[index];
                if (message is null) continue;
                _lastChatMessage = message; // 进度先记（被跳过的也算「处理过」）

                var text = ReadChatText(message);
                if (string.IsNullOrWhiteSpace(text)) continue;
                // 系统消息（「> 你已加入」这类）不是人说的，跳过
                if (text.StartsWith("> ")) continue;

                /*
                 * 跳过她自己说的（20261101）：
                 * ① 名字前缀——1.6 把说话人名字也拼进正文（`汐：内容`）；
                 * ② `RecentSaid` 兜底（`Actions.Say` 发出时记的原文，按前 20 字比，防截断差异）。
                 * 旧判据 `source == Game1.player.UniqueMultiplayerID` **永远不命中**：
                 * `ChatMessage` 在 1.6 没有发送者字段，`sourceFarmer` 读不到，恒为 -1。
                 */
                if (me is not null && text.StartsWith(me.Name + "：")) continue;
                if (RecentSaid.Contains(text)) continue;

                var rawSource = ReadMember(message, "sourceFarmer", "SourceFarmer", "farmerId", "FarmerId");
                var source = rawSource is long id ? id : -1;
                var from = source > 0
                    ? Game1.GetPlayer(source)?.Name ?? $"玩家{source}"
                    : "?";

                var line = JsonSerializer.Serialize(new
                {
                    at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                    from,
                    text,
                });
                File.AppendAllText(Paths.ChatFile, line + "\n", new UTF8Encoding(false));
            }
        }
        catch (Exception ex)
        {
            // 聊天记不下来不该影响游戏
            Monitor.Log($"写聊天记录失败：{ex.Message}", LogLevel.Trace);
        }
    }

    private void OnUpdateTicked(object? sender, UpdateTickedEventArgs e)
    {
        var nowMs = Game1.currentGameTime?.TotalGameTime.TotalMilliseconds ?? 0;
        if (nowMs <= 0) return;

        // 客户端实例（farmhand）不写状态、不读命令、不记聊天——桥只归 host
        if (IsFarmhand()) return;

        // 失焦别暂停：不然窗口一没焦点，下面的节流和命令全都停摆（见 ForceUnfocusedPlay）
        ForceUnfocusedPlay();

        // 自动读档后 TitleMenu 会残留（`SaveGame.Load` 绕过了它的关闭逻辑），读档完成时清掉，
        // 免得 `activeClickableMenu` 一直是 TitleMenu、`menu` 字段一直报「标题」
        if (WorldState.IsWorldLoaded() && Game1.activeClickableMenu is StardewValley.Menus.TitleMenu)
        {
            Game1.activeClickableMenu = null;
        }

        // 20261031：游戏内聊天（SMAPI 没有聊天事件，只能轮询 chatBox）
        PollChat();

        // 换地图了就丢掉寻路控制器（见 DropControllerOnWarp）
        DropControllerOnWarp();

        try
        {
            if (nowMs - lastStateAtMs >= Config.StateIntervalMs)
            {
                lastStateAtMs = nowMs;
                Writer.WriteInGame();
            }

            if (nowMs - lastCommandAtMs >= Config.CommandIntervalMs)
            {
                lastCommandAtMs = nowMs;
                Reader.PollAndExecute();
            }
        }
        catch (Exception ex)
        {
            // 写状态 / 读命令失败**不能**把游戏搞崩：一局玩到一半崩掉比「她卡住」糟得多
            if (!warnedFallback)
            {
                warnedFallback = true;
                Monitor.Log($"桥出错（后续只记 Trace）：{ex}", LogLevel.Warn);
            }
            else
            {
                Monitor.Log($"桥出错：{ex.Message}", LogLevel.Trace);
            }
        }
    }
}
