using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.Json;
using StardewModdingAPI;
using StardewValley;

namespace XiStardewBridge;

/// <summary>Node 写进 command.txt 的那一行（小写字段，反序列化忽略大小写）</summary>
public sealed class CommandDto
{
    public int Id { get; set; }
    public string Cmd { get; set; } = "";
    public int? X { get; set; }
    public int? Y { get; set; }
    /// <summary>`goto` 可选：换地图（同名地图才生效，S1 只支持当前地图内走）</summary>
    public string? Location { get; set; }
    /// <summary>`plant` 的种子名（按名字，不用数字 id）</summary>
    public string? Seed { get; set; }
    /// <summary>`say` 要说的话（游戏内聊天）</summary>
    public string? Text { get; set; }
    /// <summary>`host` 的存档名（自动读档 + 开多人房间）</summary>
    public string? Save { get; set; }
    /// <summary>`select` 要换到手里的东西，按名字给（比如「锄头」）</summary>
    public string? Name { get; set; }
    /// <summary>`select` 的另一种给法：快捷栏第几格（0 起，0~11）</summary>
    public int? Slot { get; set; }
}

/// <summary>
/// 读命令（27 号 §4.1）：每 150ms 看一眼 command.txt → 读到即删 → 执行 → 把回执写进状态。
///
/// **同 `actionId` 不重复执行**（约定 6）：Node 等不到回执会重发同一条，
/// 重复播种 / 重复扣体力的 bug 就出在这儿。这里用 `_done` 记已执行过的 id，
/// 重发时**直接再回一次上次的结果**（不回执的话 Node 会一直等）。
/// </summary>
public sealed class CommandReader
{
    private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    private readonly BridgePaths _paths;
    private readonly IMonitor _monitor;
    private readonly ModConfig _config;
    private readonly StateWriter _writer;
    private readonly Actions _actions;

    /// <summary>已执行过的 id → 回执（防重复执行；只留最近 200 条，防止一局玩久了涨内存）</summary>
    private readonly Dictionary<int, ActionReceipt> _done = new();
    private readonly Queue<int> _doneOrder = new();

    public CommandReader(BridgePaths paths, IMonitor monitor, ModConfig config, StateWriter writer)
    {
        _paths = paths;
        _monitor = monitor;
        _config = config;
        _writer = writer;
        _actions = new Actions(monitor, config);
    }

    /// <summary>轮询一次（由 ModEntry 按 150ms 节流调用）</summary>
    public void PollAndExecute()
    {
        if (!File.Exists(_paths.CommandFile)) return;

        string raw;
        try
        {
            raw = File.ReadAllText(_paths.CommandFile, Utf8NoBom).Trim();
            // 读到就删：不留半条命令给下一拍（删不掉也不影响，上一行已经读到了）
            File.Delete(_paths.CommandFile);
        }
        catch (IOException)
        {
            // 文件正被 Node 写（极少见：Node 是原子写）；这一拍先跳过
            return;
        }
        catch (Exception ex)
        {
            _monitor.Log($"读命令失败：{ex.Message}", LogLevel.Warn);
            return;
        }

        if (string.IsNullOrWhiteSpace(raw)) return;

        CommandDto? command;
        try
        {
            command = JsonSerializer.Deserialize<CommandDto>(raw, JsonOptions);
        }
        catch (JsonException ex)
        {
            _monitor.Log($"命令不是合法 JSON，丢掉：{ex.Message}（原文 {raw}）", LogLevel.Warn);
            return;
        }
        if (command is null || command.Id <= 0 || string.IsNullOrWhiteSpace(command.Cmd))
        {
            _monitor.Log($"命令缺 id 或 cmd，丢掉：{raw}", LogLevel.Warn);
            return;
        }

        // 重发同一条：只重发回执，不再执行
        if (_done.TryGetValue(command.Id, out var previous))
        {
            _writer.LastReceipt = previous;
            _monitor.Log($"命令 {command.Id} 重复（{command.Cmd}），只回执不重复执行", LogLevel.Trace);
            return;
        }

        var receipt = Execute(command);
        Remember(command.Id, receipt);
        _writer.LastReceipt = receipt;

        _monitor.Log(
            $"命令 {command.Id}（{command.Cmd}）：{(receipt.Ok ? "成功" : "失败")} —— {receipt.Detail}",
            receipt.Ok ? LogLevel.Info : LogLevel.Warn);
    }

    private ActionReceipt Execute(CommandDto command)
    {
        /*
         * `host` 特殊：它要**在标题界面**执行（读档之前世界还没加载），
         * 所以必须先于下面的 `IsWorldReady` 检查——否则永远走不到读档。
         */
        if (command.Cmd == "host")
        {
            try
            {
                var (ok, detail) = _actions.Host(command);
                return new ActionReceipt { Id = command.Id, Ok = ok, Detail = detail };
            }
            catch (Exception ex)
            {
                _monitor.Log($"执行 host 抛异常：{ex}", LogLevel.Error);
                return new ActionReceipt { Id = command.Id, Ok = false, Detail = $"执行出错：{ex.GetType().Name} {ex.Message}" };
            }
        }

        // 不能动手时**直接拒绝并说清卡在哪**——硬执行会在地图加载 / 过场里做出怪事
        if (!WorldState.IsWorldLoaded())
        {
            return new ActionReceipt { Id = command.Id, Ok = false, Detail = "还没读档进农场" };
        }
        if (!IsActionable())
        {
            var menu = Game1.activeClickableMenu?.GetType().Name;
            return new ActionReceipt
            {
                Id = command.Id,
                Ok = false,
                Detail = menu is null ? "现在动不了（过场 / 黑屏 / 角色被控）" : $"现在有个菜单开着：{menu}",
            };
        }

        try
        {
            var (ok, detail) = command.Cmd switch
            {
                "goto" => _actions.Goto(command),
                "use" => _actions.Use(command),
                "touch" => _actions.Touch(command),
                "plant" => _actions.Plant(command),
                "sleep" => _actions.Sleep(command),
                "say" => _actions.Say(command),
                "select" => _actions.Select(command),
                _ => (false, $"不认识的动作「{command.Cmd}」（只有 goto / use / touch / plant / sleep / say / select）"),
            };
            return new ActionReceipt { Id = command.Id, Ok = ok, Detail = detail };
        }
        catch (Exception ex)
        {
            // 动作抛异常不能把游戏带崩：如实回一句「崩在哪」
            _monitor.Log($"执行 {command.Cmd} 抛异常：{ex}", LogLevel.Error);
            return new ActionReceipt { Id = command.Id, Ok = false, Detail = $"执行出错：{ex.GetType().Name} {ex.Message}" };
        }
    }

    /// <summary>与 StateWriter.IsActionable 同口径（两处必须一致，否则「状态说能动手、命令却被拒」）</summary>
    private static bool IsActionable()
    {
        if (!WorldState.IsWorldLoaded()) return false;
        if (Game1.currentLocation is null) return false;
        if (Game1.eventUp) return false;
        if (Game1.killScreen) return false;
        if (Game1.fadeToBlack) return false;
        // 与 StateWriter 同步：漏了这条会在游戏暂停时报「能动」
        if (Game1.paused) return false;
        if (!Game1.player.CanMove) return false;
        return true;
    }

    private void Remember(int id, ActionReceipt receipt)
    {
        _done[id] = receipt;
        _doneOrder.Enqueue(id);
        while (_doneOrder.Count > 200)
        {
            var oldest = _doneOrder.Dequeue();
            _done.Remove(oldest);
        }
    }
}
