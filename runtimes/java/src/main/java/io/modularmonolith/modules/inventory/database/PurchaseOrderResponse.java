package io.modularmonolith.modules.inventory.database;

import java.time.Instant;
import java.util.UUID;

public record PurchaseOrderResponse(UUID id, UUID productId, String sku, String productName, String supplier,
                                    int orderedQuantity, int receivedQuantity, String status,
                                    Instant createdAtUtc, Instant updatedAtUtc) {
}
