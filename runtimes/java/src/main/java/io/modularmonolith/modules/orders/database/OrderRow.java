package io.modularmonolith.modules.orders.database;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

public record OrderRow(
        UUID id,
        String orderNumber,
        UUID customerId,
        String customerName,
        String customerEmail,
        String shippingStreet,
        String shippingCity,
        String shippingCountry,
        String shippingPostalCode,
        String currency,
        BigDecimal totalAmount,
        String status,
        String carrier,
        String trackingCode,
        String rejectionReason,
        String cancellationReason,
        Instant createdAtUtc,
        Instant updatedAtUtc,
        List<OrderItemRow> items) {
}
