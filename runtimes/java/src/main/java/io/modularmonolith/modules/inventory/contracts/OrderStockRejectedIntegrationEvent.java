package io.modularmonolith.modules.inventory.contracts;

import io.modularmonolith.common.eventbus.IIntegrationEvent;
import java.time.Instant;
import java.util.UUID;

public record OrderStockRejectedIntegrationEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID orderId,
        String orderNumber,
        String reason) implements IIntegrationEvent {
}
