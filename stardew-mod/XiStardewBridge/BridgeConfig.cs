using System;
using System.IO;

namespace XiStardewBridge;

/// <summary>
/// mod 配置（SMAPI 自动读写 mods/XiStardewBridge/config.json）。
///
/// **桥目录只认 Node 启动游戏时注入的 `STV_BRIDGE_DIR`**（20261101 裁决，见 `BridgePaths.TryCreate`），
/// 这个字段已废弃、不再参与解析，留空即可。
/// </summary>
public sealed class ModConfig
{
    /// <summary>
    /// **已废弃（20261101）**：填了也不会用，只在 SMAPI 日志里留一条说明。
    ///
    /// 原因：同机双开时两个实例读的是**同一份** `config.json`，填了绝对路径就是两个实例
    /// 往同一份 `state.json` 写、抢同一个 `command.txt`——停在标题界面的那个窗口会把
    /// 「在标题」盖到 host 的真状态上，还把命令吃掉回「还没读档进农场」。
    /// 改成「只有被机器人拉起的实例才参与桥」：环境变量是**客观事实**（谁 spawn 的），
    /// 标题 / 农场、host / 客座都影响不到它。
    /// </summary>
    public string BridgeDir { get; set; } = "";

    /// <summary>写状态的间隔（毫秒）。200ms 是设计值：够她判断，又不至于把磁盘刷爆。</summary>
    public int StateIntervalMs { get; set; } = 200;

    /// <summary>轮询命令的间隔（毫秒）。150ms：她点一下到动起来之间最多等这么久。</summary>
    public int CommandIntervalMs { get; set; } = 150;

    /// <summary>「附近」半径（格）。只给 12 格内的东西，别把整张地图塞进去。</summary>
    public int NearbyRadius { get; set; } = 12;

    /// <summary>总开关。关掉 = 不写状态也不接命令（多人里客户端实例用它降级成占位）。</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>背包最多报几格（默认 24：一排，够她判断「有没有种子」）。</summary>
    public int MaxInventorySlots { get; set; } = 24;
}

/// <summary>桥用到的三个文件路径（state.json / state.seq / command.txt）</summary>
public sealed class BridgePaths
{
    public string Dir { get; }
    public string StateFile { get; }
    public string SeqFile { get; }
    public string CommandFile { get; }
    /// <summary>20261031：游戏内聊天（多人）。mod 追加写，Node 读走即截断</summary>
    public string ChatFile { get; }

    private BridgePaths(string dir)
    {
        Dir = dir;
        Directory.CreateDirectory(Dir);
        StateFile = Path.Combine(Dir, "state.json");
        SeqFile = Path.Combine(Dir, "state.seq");
        CommandFile = Path.Combine(Dir, "command.txt");
        ChatFile = Path.Combine(Dir, "chat.jsonl");
    }

    /// <summary>
    /// 建桥路径；**返回 null = 这个实例不参与桥**（不写状态、不接命令、不记聊天）。
    ///
    /// 判据只有一个：**环境变量 `STV_BRIDGE_DIR` 在不在**。
    /// 它由 Node 的 `StvSession` spawn 游戏时注入（`src/stardew/session.ts`），
    /// 所以「有它」= 这个进程是机器人拉起来的那个；橘子自己双击开的窗口没有它。
    ///
    /// 为什么不用游戏状态判（旧写法 `IsFarmhand()`）：同机双开时，橘子那窗只要还停在
    /// **标题界面**，`IsWorldLoaded()` 就是 false → 不算 farmhand → 照写照抢命令，
    /// 把 host 的真状态盖成「标题」、把命令吃掉回「还没读档进农场」（20261101 真机踩到）。
    /// 环境变量与游戏处于哪个界面无关，才判得准。
    ///
    /// `config.json` 的 `BridgeDir` 已废弃：填了也只用日志提醒、不参与解析——
    /// 两份实例读的是同一份 `config.json`，靠它区分不了「谁是机器人拉起的」。
    /// </summary>
    /// <param name="modDirectory">mod 目录（仅用于日志里说清是哪个实例）</param>
    /// <param name="config">mod 配置（只读 `BridgeDir` 用于「你填了但没用」的提醒）</param>
    /// <param name="reason">不参与桥时的人话原因（参与时为空串）</param>
    public static BridgePaths? TryCreate(string modDirectory, ModConfig config, out string reason)
    {
        var fromEnv = Environment.GetEnvironmentVariable("STV_BRIDGE_DIR");
        if (!string.IsNullOrWhiteSpace(fromEnv))
        {
            reason = "";
            return new BridgePaths(Path.GetFullPath(fromEnv.Trim()));
        }

        reason = string.IsNullOrWhiteSpace(config.BridgeDir)
            ? "没有环境变量 STV_BRIDGE_DIR —— 这个游戏不是你（机器人）拉起来的，本实例不参与桥：" +
              "不写状态、不接命令、不记聊天。要她玩就让她用 stv_join 启动游戏。"
            : $"config.json 里的 BridgeDir 已废弃（值：{config.BridgeDir}），当前不参与解析；" +
              "且本进程没有 STV_BRIDGE_DIR —— 不是机器人拉起来的，本实例不参与桥。" +
              "把 BridgeDir 留空即可（桥目录由机器人启动游戏时注入）。";
        _ = modDirectory;
        return null;
    }
}
