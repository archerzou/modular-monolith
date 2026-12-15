package io.modularmonolith.modules.catalog.domain.products;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.UUID;

public record ProductPriceUpdatedDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID productId,
        String sku,
        BigDecimal previousUnitPrice,
        BigDecimal newUnitPrice,
        String currency) implements IDomainEvent {

    public ProductPriceUpdatedDomainEvent(
            UUID productId,
            String sku,
            BigDecimal previousUnitPrice,
            BigDecimal newUnitPrice,
            String currency,
            Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, productId, sku, previousUnitPrice, newUnitPrice, currency);
    }
}
