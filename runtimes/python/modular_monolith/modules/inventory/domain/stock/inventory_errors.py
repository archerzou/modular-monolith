from __future__ import annotations

from uuid import UUID

from modular_monolith.common.domain import Error


class InventoryErrors:
    INVALID_QUANTITY = Error.problem("Inventory.InvalidQuantity", "Stock quantity must be positive.")
    DISCONTINUED_PRODUCT = Error.problem(
        "Inventory.DiscontinuedProduct",
        "Cannot restock a discontinued product.",
    )
    STOCK_CAPACITY_EXCEEDED = Error.conflict(
        "Inventory.StockCapacityExceeded",
        "Stock on hand would exceed its capacity.",
    )
    NEGATIVE_ON_HAND = Error.problem(
        "Inventory.NegativeOnHand",
        "Stock adjustment cannot reduce available stock below zero.",
    )

    @staticmethod
    def stock_item_not_found(product_id: UUID) -> Error:
        return Error.not_found(
            "Inventory.StockItemNotFound",
            f"Stock item for product '{product_id}' was not found.",
        )

    @staticmethod
    def reservation_not_found(order_id: UUID) -> Error:
        return Error.not_found(
            "Inventory.ReservationNotFound",
            f"Stock reservation for order '{order_id}' was not found.",
        )

    @staticmethod
    def insufficient_stock(sku: str, requested: int, available: int) -> Error:
        return Error.conflict(
            "Inventory.InsufficientStock",
            f"Insufficient available stock for SKU '{sku}': requested {requested}, available {available}.",
        )
