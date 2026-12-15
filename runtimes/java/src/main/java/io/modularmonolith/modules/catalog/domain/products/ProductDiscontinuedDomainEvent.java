package io.modularmonolith.modules.catalog.domain.products;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

public record ProductDiscontinuedDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID productId,
        String sku) implements IDomainEvent {

    public ProductDiscontinuedDomainEvent(UUID productId, String sku, Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, productId, sku);
    }
}
