package io.modularmonolith.modules.orders.contracts;

import io.modularmonolith.common.eventbus.IIntegrationEvent;
import java.time.Instant;
import java.util.UUID;

public record OrderCancelledIntegrationEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID orderId,
        String orderNumber,
        String reason) implements IIntegrationEvent {
}
