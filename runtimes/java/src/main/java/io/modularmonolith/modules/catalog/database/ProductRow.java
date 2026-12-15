package io.modularmonolith.modules.catalog.database;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.UUID;

public record ProductRow(
        UUID id,
        UUID categoryId,
        String categoryName,
        String sku,
        String name,
        String description,
        BigDecimal unitPrice,
        String currency,
        int weightGrams,
        String status,
        Instant createdAtUtc,
        Instant updatedAtUtc) {
}
