package io.modularmonolith.modules.shipments.domain.shipments;

import java.util.UUID;

public record ShipmentItemInput(UUID productId, String sku, String productName, int quantity) {
}
