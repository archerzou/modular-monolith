package io.modularmonolith.modules.catalog.contracts;

import io.modularmonolith.common.eventbus.IIntegrationEvent;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.UUID;

public record ProductPriceUpdatedIntegrationEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID productId,
        String sku,
        BigDecimal previousUnitPrice,
        BigDecimal newUnitPrice,
        String currency) implements IIntegrationEvent {
}
