package io.modularmonolith.modules.catalog.database;

import java.time.Instant;
import java.util.UUID;

public record CategoryRow(
        UUID id,
        String slug,
        String name,
        String description,
        int productCount,
        Instant createdAtUtc) {
}
