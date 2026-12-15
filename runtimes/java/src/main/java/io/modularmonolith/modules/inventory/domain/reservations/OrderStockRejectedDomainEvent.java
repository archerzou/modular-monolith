package io.modularmonolith.modules.inventory.domain.reservations;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

public record OrderStockRejectedDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID orderId,
        String orderNumber,
        String reason) implements IDomainEvent {

    public OrderStockRejectedDomainEvent(UUID orderId, String orderNumber, String reason, Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, orderId, orderNumber, reason);
    }
}
