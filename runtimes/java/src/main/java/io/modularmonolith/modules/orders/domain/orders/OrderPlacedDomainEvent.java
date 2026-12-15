package io.modularmonolith.modules.orders.domain.orders;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

public record OrderPlacedDomainEvent(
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
        List<OrderLineSnapshot> items) implements IDomainEvent {

    public OrderPlacedDomainEvent(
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
            List<OrderLineSnapshot> items,
            Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, orderId, orderNumber, customerId,
                customerName, recipientName, customerEmail, shippingStreet, shippingCity, shippingCountry, shippingPostalCode,
                List.copyOf(items));
    }
}
