package io.modularmonolith.modules.orders.contracts;

import java.math.BigDecimal;
import java.util.UUID;

public record OrderLineItemContract(
        UUID productId,
        String sku,
        String productName,
        int quantity,
        BigDecimal unitPrice) {
}
