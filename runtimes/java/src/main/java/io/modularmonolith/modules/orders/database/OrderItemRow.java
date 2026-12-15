package io.modularmonolith.modules.orders.database;

import java.math.BigDecimal;
import java.util.UUID;

public record OrderItemRow(
        UUID id,
        UUID productId,
        String sku,
        String productName,
        int quantity,
        BigDecimal unitPrice,
        BigDecimal lineTotal) {
}
