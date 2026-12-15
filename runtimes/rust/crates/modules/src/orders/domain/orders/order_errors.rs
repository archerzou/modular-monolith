use modular_monolith_common::domain::AppError;
use uuid::Uuid;

use super::OrderStatus;

pub struct OrderErrors;

impl OrderErrors {
    pub fn not_found(order_id: Uuid) -> AppError {
        AppError::not_found(
            "Orders.NotFound",
            format!("Order '{order_id}' was not found."),
        )
    }

    pub fn customer_not_found(customer_id: Uuid) -> AppError {
        AppError::not_found(
            "Orders.CustomerNotFound",
            format!("Customer '{customer_id}' has not been registered in Orders."),
        )
    }

    pub fn product_unavailable(product_id: Uuid) -> AppError {
        AppError::problem(
            "Orders.ProductUnavailable",
            format!("Product '{product_id}' is not active in the catalog."),
        )
    }

    pub fn empty_order() -> AppError {
        AppError::problem(
            "Orders.EmptyItems",
            "An order must contain at least one line item.",
        )
    }

    pub fn mixed_currencies() -> AppError {
        AppError::problem(
            "Orders.MixedCurrencies",
            "All items in an order must share the same currency.",
        )
    }

    pub fn cannot_cancel(status: OrderStatus) -> AppError {
        AppError::conflict(
            "Orders.CannotCancel",
            format!("Order in status '{}' cannot be cancelled.", status.as_str()),
        )
    }

    pub fn fulfilment_started() -> AppError {
        AppError::conflict(
            "Orders.FulfilmentStarted",
            "The warehouse has started picking this order, so it can no longer be cancelled.",
        )
    }

    pub fn idempotency_key_conflict() -> AppError {
        AppError::conflict(
            "Orders.IdempotencyKeyConflict",
            "An order with this idempotency key was placed concurrently.",
        )
    }
}
