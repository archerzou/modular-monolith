use modular_monolith_common::domain::AppError;
use uuid::Uuid;

pub struct InventoryErrors;

impl InventoryErrors {
    pub fn stock_item_not_found(product_id: Uuid) -> AppError {
        AppError::not_found(
            "Inventory.StockItemNotFound",
            format!("Stock item for product '{product_id}' was not found."),
        )
    }

    pub fn invalid_quantity() -> AppError {
        AppError::problem(
            "Inventory.InvalidQuantity",
            "Stock quantity must be positive.",
        )
    }

    pub fn discontinued_restock_forbidden() -> AppError {
        AppError::problem(
            "Inventory.DiscontinuedProduct",
            "Cannot restock a discontinued product.",
        )
    }

    pub fn insufficient_stock(sku: &str, requested: i32, available: i32) -> AppError {
        AppError::conflict(
            "Inventory.InsufficientStock",
            format!(
                "Insufficient available stock for SKU '{sku}': requested {requested}, available {available}."
            ),
        )
    }

    pub fn stock_capacity_exceeded() -> AppError {
        AppError::conflict(
            "Inventory.StockCapacityExceeded",
            "The stock change would exceed stock capacity.",
        )
    }

    pub fn negative_on_hand() -> AppError {
        AppError::problem(
            "Inventory.NegativeOnHand",
            "Stock adjustment cannot reduce available stock below zero.",
        )
    }
}
