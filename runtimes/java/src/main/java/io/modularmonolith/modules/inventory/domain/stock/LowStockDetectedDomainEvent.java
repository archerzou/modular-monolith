package io.modularmonolith.modules.inventory.domain.stock;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

public record LowStockDetectedDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID productId,
        String sku,
        String productName,
        int availableQuantity,
        int reorderThreshold) implements IDomainEvent {

    public LowStockDetectedDomainEvent(
            UUID productId,
            String sku,
            String productName,
            int availableQuantity,
            int reorderThreshold,
            Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, productId, sku, productName, availableQuantity, reorderThreshold);
    }
}
