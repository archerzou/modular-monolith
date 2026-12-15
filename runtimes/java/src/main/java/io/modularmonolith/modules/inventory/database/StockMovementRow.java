package io.modularmonolith.modules.inventory.database;

import java.time.Instant;
import java.util.UUID;

public record StockMovementRow(
        UUID id,
        UUID productId,
        String sku,
        String movementType,
        int quantityDelta,
        String reference,
        Instant occurredAtUtc) {
}
