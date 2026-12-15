package io.modularmonolith.modules.inventory.features;

import java.util.Locale;
import java.util.Map;

/**
 * Opening stock for the demo catalog. Inventory owns stock levels and reorder thresholds, so the demo seed
 * says here, by SKU, what the warehouse holds when each demo product is first provisioned. Every other
 * product starts empty and is stocked through restocks and supplier purchase orders.
 */
public final class DemoOpeningStock {
    public record Level(int quantity, int reorderThreshold) {
    }

    private static final Level EMPTY = new Level(0, 0);

    private static final Map<String, Level> DEMO_LEVELS = Map.of(
            "SRV-BLADE-X2", new Level(18, 5),
            "GPU-MOD-H200", new Level(2, 3),
            "SW-TOR-400G", new Level(12, 4),
            "OPT-QSFP-DD", new Level(60, 15),
            "EDG-GW-PRO", new Level(24, 6),
            "EDG-NPU-MINI", new Level(15, 5));

    private volatile boolean enabled;

    /** Turns on the demo opening stock; the host calls it only when it seeds demo data. */
    public void enable() {
        enabled = true;
    }

    /** The opening quantity and reorder threshold for a SKU, or zeros. */
    public Level levelFor(String sku) {
        if (!enabled || sku == null) {
            return EMPTY;
        }
        return DEMO_LEVELS.getOrDefault(sku.trim().toUpperCase(Locale.ROOT), EMPTY);
    }
}
