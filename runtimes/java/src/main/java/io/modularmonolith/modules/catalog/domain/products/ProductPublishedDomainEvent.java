package io.modularmonolith.modules.catalog.domain.products;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.UUID;

public record ProductPublishedDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID productId,
        String sku,
        String name,
        BigDecimal unitPrice,
        String currency) implements IDomainEvent {

    public ProductPublishedDomainEvent(
            UUID productId,
            String sku,
            String name,
            BigDecimal unitPrice,
            String currency,
            Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, productId, sku, name, unitPrice, currency);
    }
}
