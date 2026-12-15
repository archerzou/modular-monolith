package io.modularmonolith.modules.catalog.contracts;

import io.modularmonolith.common.eventbus.IIntegrationEvent;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.UUID;

public record ProductPublishedIntegrationEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID productId,
        String sku,
        String name,
        BigDecimal unitPrice,
        String currency) implements IIntegrationEvent {
}
