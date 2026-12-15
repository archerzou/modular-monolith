package io.modularmonolith.modules.shipments.contracts;

import io.modularmonolith.common.eventbus.IIntegrationEvent;
import java.time.Instant;
import java.util.UUID;

/** Tells Orders the warehouse started work on a shipment, so its order can no longer be cancelled. */
public record ShipmentFulfilmentStartedIntegrationEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID shipmentId,
        String shipmentNumber,
        UUID orderId) implements IIntegrationEvent {
}
