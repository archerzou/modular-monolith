package io.modularmonolith.modules.orders.domain.orders;

import io.modularmonolith.common.domain.DomainError;
import java.util.UUID;

public final class OrderErrors {
    public static final DomainError EMPTY_ORDER =
            DomainError.problem("Orders.EmptyItems", "An order must contain at least one line item.");
    public static final DomainError MIXED_CURRENCIES =
            DomainError.problem("Orders.MixedCurrencies", "All items in an order must share the same currency.");
    public static final DomainError FULFILMENT_STARTED = DomainError.conflict(
            "Orders.FulfilmentStarted",
            "The warehouse has started picking this order, so it can no longer be cancelled.");

    private OrderErrors() {
    }

    public static DomainError notFound(UUID orderId) {
        return DomainError.notFound("Orders.NotFound", "Order '" + orderId + "' was not found.");
    }

    public static DomainError customerNotFound(UUID customerId) {
        return DomainError.notFound("Orders.CustomerNotFound", "Customer '" + customerId + "' has not been registered in Orders.");
    }

    public static DomainError productUnavailable(UUID productId) {
        return DomainError.problem("Orders.ProductUnavailable", "Product '" + productId + "' is not active in the catalog.");
    }

    public static DomainError cannotCancelInStatus(OrderStatus status) {
        return DomainError.conflict("Orders.CannotCancel", "Order in status '" + status + "' cannot be cancelled.");
    }
}
