using System.Collections.Generic;
using Microsoft.Xna.Framework;
using StardewValley;
using StardewValley.TerrainFeatures;

namespace XiStardewBridge;

/// <summary>
/// 「这一格上有什么」——`use` 的前后对照与状态里的「脚下」共用一套说法（20261101）。
///
/// 为什么单独拎出来：两处都对同一件事下结论，口径分开写迟早会一边说「耕地」、一边说「空地」，
/// 她就又要靠猜（真机原话：「自己脚下那格是什么，看不到」）。
/// </summary>
internal static class TileInfo
{
    /// <summary>人话描述：`耕地（空）` / `杂草` / `空地`（多件用「、」隔开）</summary>
    public static string Describe(GameLocation location, Vector2 tile)
    {
        var parts = new List<string>();

        if (location.terrainFeatures.TryGetValue(tile, out var feature) && feature is not null)
            parts.Add(FeatureName(feature));

        if (location.objects.TryGetValue(tile, out var obj) && obj is not null)
            parts.Add(obj.DisplayName);

        return parts.Count == 0 ? "空地" : string.Join("、", parts);
    }

    /// <summary>
    /// 游戏说这格能不能锄。
    ///
    /// 与锄头自己的判据同一条（`Hoe.DoFunction` 里查的是 Back 层的 `Diggable`）：
    /// 这里说「不能锄」，她就不用再白试一次。
    /// </summary>
    public static bool IsDiggable(GameLocation location, Vector2 tile)
    {
        try
        {
            return location.doesTileHaveProperty((int)tile.X, (int)tile.Y, "Diggable", "Back") is not null;
        }
        catch
        {
            return false;
        }
    }

    /// <summary>地形叫什么（只翻常见的几种，其余给类型名——别为了好看编词）</summary>
    public static string FeatureName(TerrainFeature feature) => feature switch
    {
        HoeDirt dirt => dirt.crop is null
            ? (dirt.state.Value == 1 ? "浇过水的耕地" : "耕地（空）")
            : "种着作物的耕地",
        Grass => "草丛",
        Tree => "树",
        _ => feature.GetType().Name,
    };
}
