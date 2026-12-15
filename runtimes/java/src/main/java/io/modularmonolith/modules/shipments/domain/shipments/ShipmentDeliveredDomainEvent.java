package io.modularmonolith.modules.shipments.domain.shipments;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

public record ShipmentDeliveredDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID shipmentId,
        String shipmentNumber,
        UUID orderId,
        Instant deliveredAtUtc) implements IDomainEvent {

    public ShipmentDeliveredDomainEvent(
            UUID shipmentId,
            String shipmentNumber,
            UUID orderId,
            Instant deliveredAtUtc) {
        this(Uuids.newUuid(), deliveredAtUtc, shipmentId, shipmentNumber, orderId, deliveredAtUtc);
    }
}
