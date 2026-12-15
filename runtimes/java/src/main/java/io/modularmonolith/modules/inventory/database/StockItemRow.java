package io.modularmonolith.modules.inventory.database;

import java.time.Instant;
import java.util.UUID;

public record StockItemRow(
        UUID id,
        UUID productId,
        String sku,
        String productName,
        int quantityOnHand,
        int quantityReserved,
        int availableQuantity,
        int reorderThreshold,
        boolean isLowStock,
        boolean isDiscontinued,
        Instant updatedAtUtc) {
}
