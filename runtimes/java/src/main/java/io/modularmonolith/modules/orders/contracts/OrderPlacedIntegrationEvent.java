package io.modularmonolith.modules.orders.contracts;

import io.modularmonolith.common.eventbus.IIntegrationEvent;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

public record OrderPlacedIntegrationEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID orderId,
        String orderNumber,
        UUID customerId,
        String customerName,
        String recipientName,
        String customerEmail,
        String shippingStreet,
        String shippingCity,
        String shippingCountry,
        String shippingPostalCode,
        List<OrderLineItemContract> items) implements IIntegrationEvent {
}
