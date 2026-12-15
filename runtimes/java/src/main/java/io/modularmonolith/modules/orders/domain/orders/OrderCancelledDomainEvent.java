package io.modularmonolith.modules.orders.domain.orders;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

public record OrderCancelledDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID orderId,
        String orderNumber,
        String reason) implements IDomainEvent {

    public OrderCancelledDomainEvent(UUID orderId, String orderNumber, String reason, Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, orderId, orderNumber, reason);
    }
}
