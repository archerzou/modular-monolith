package io.modularmonolith.modules.shipments.domain.shipments;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

/** Raised once, when the warehouse first moves a shipment out of Pending. */
public record ShipmentFulfilmentStartedDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID shipmentId,
        String shipmentNumber,
        UUID orderId) implements IDomainEvent {

    public ShipmentFulfilmentStartedDomainEvent(UUID shipmentId, String shipmentNumber, UUID orderId, Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, shipmentId, shipmentNumber, orderId);
    }
}
