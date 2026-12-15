package io.modularmonolith.modules.inventory.domain.stock;

import io.modularmonolith.common.domain.DomainError;
import java.util.UUID;

public final class InventoryErrors {
    public static final DomainError INVALID_QUANTITY =
            DomainError.problem("Inventory.InvalidQuantity", "Stock quantity must be positive.");
    public static final DomainError DISCONTINUED_RESTOCK_FORBIDDEN =
            DomainError.problem("Inventory.DiscontinuedProduct", "Cannot restock a discontinued product.");
    public static final DomainError NEGATIVE_ON_HAND =
            DomainError.problem("Inventory.NegativeOnHand", "Stock adjustment cannot reduce available stock below zero.");

    private InventoryErrors() {
    }

    public static DomainError stockItemNotFound(UUID productId) {
        return DomainError.notFound("Inventory.StockItemNotFound", "Stock item for product '" + productId + "' was not found.");
    }

    public static DomainError insufficientStock(String sku, int requested, int available) {
        return DomainError.conflict(
                "Inventory.InsufficientStock",
                "Insufficient available stock for SKU '" + sku + "': requested " + requested + ", available " + available + ".");
    }
}
