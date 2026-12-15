package io.modularmonolith.modules.orders.domain.orders;

import java.math.BigDecimal;
import java.util.UUID;

public record OrderLineSnapshot(
        UUID productId,
        String sku,
        String productName,
        int quantity,
        BigDecimal unitPrice) {
}
