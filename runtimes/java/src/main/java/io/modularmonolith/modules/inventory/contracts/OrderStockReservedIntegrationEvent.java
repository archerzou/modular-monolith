package io.modularmonolith.modules.inventory.contracts;

import io.modularmonolith.common.eventbus.IIntegrationEvent;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

public record OrderStockReservedIntegrationEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID orderId,
        UUID customerId,
        String orderNumber,
        String recipientName,
        String shippingStreet,
        String shippingCity,
        String shippingCountry,
        String shippingPostalCode,
        List<ReservedOrderLineContract> reservedItems) implements IIntegrationEvent {
}
