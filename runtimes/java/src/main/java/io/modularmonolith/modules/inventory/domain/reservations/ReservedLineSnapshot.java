package io.modularmonolith.modules.inventory.domain.reservations;

import java.util.UUID;

public record ReservedLineSnapshot(UUID productId, String sku, String productName, int quantity) {
}
