namespace ModularMonolith.Modules.Inventory;

/// <summary>
/// Opening stock for the demo catalog. Inventory owns stock levels and reorder thresholds, so the demo seed
/// says here, by SKU, what the warehouse holds when each demo product is first provisioned. Every other
/// product starts empty and is stocked through restocks and supplier purchase orders.
/// </summary>
public sealed class DemoOpeningStock
{
    private static readonly Dictionary<string, (int Quantity, int ReorderThreshold)> DemoLevels = new(StringComparer.Ordinal)
    {
        ["SRV-BLADE-X2"] = (18, 5),
        ["GPU-MOD-H200"] = (2, 3),
        ["SW-TOR-400G"] = (12, 4),
        ["OPT-QSFP-DD"] = (60, 15),
        ["EDG-GW-PRO"] = (24, 6),
        ["EDG-NPU-MINI"] = (15, 5)
    };

    private volatile bool _enabled;

    public void Enable() => _enabled = true;

    internal (int Quantity, int ReorderThreshold) For(string sku) =>
        _enabled && DemoLevels.TryGetValue(sku.Trim().ToUpperInvariant(), out (int Quantity, int ReorderThreshold) level)
            ? level
            : (0, 0);
}
