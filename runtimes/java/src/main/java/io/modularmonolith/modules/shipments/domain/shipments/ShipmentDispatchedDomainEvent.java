package io.modularmonolith.modules.shipments.domain.shipments;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

public record ShipmentDispatchedDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID shipmentId,
        String shipmentNumber,
        UUID orderId,
        String carrier,
        String trackingCode) implements IDomainEvent {

    public ShipmentDispatchedDomainEvent(
            UUID shipmentId,
            String shipmentNumber,
            UUID orderId,
            String carrier,
            String trackingCode,
            Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, shipmentId, shipmentNumber, orderId, carrier, trackingCode);
    }
}
