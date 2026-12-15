from __future__ import annotations

from uuid import UUID

from modular_monolith.common.domain import Error
from modular_monolith.modules.orders.domain.orders.order_status import OrderStatus


class OrderErrors:
    EMPTY_ITEMS = Error.problem("Orders.EmptyItems", "An order must contain at least one line item.")
    MIXED_CURRENCIES = Error.problem(
        "Orders.MixedCurrencies",
        "All items in an order must share the same currency.",
    )
    FULFILMENT_STARTED = Error.conflict(
        "Orders.FulfilmentStarted",
        "The warehouse has started picking this order, so it can no longer be cancelled.",
    )

    @staticmethod
    def not_found(order_id: UUID) -> Error:
        return Error.not_found("Orders.NotFound", f"Order '{order_id}' was not found.")

    @staticmethod
    def customer_not_found(customer_id: UUID) -> Error:
        return Error.not_found(
            "Orders.CustomerNotFound",
            f"Customer '{customer_id}' has not been registered in Orders.",
        )

    @staticmethod
    def product_unavailable(product_id: UUID) -> Error:
        return Error.problem(
            "Orders.ProductUnavailable",
            f"Product '{product_id}' is not active in the catalog.",
        )

    @staticmethod
    def cannot_cancel_in_status(status: OrderStatus) -> Error:
        return Error.conflict(
            "Orders.CannotCancel",
            f"Order in status '{status}' cannot be cancelled.",
        )
