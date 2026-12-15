import { type DomainError, Errors } from "../../../../common/domain/index.js";
import type { OrderStatus } from "./order-status.js";

export const OrderErrors = {
  notFound(orderId: string): DomainError {
    return Errors.notFound("Orders.NotFound", `Order '${orderId}' was not found.`);
  },
  customerNotFound(customerId: string): DomainError {
    return Errors.notFound(
      "Orders.CustomerNotFound",
      `Customer '${customerId}' has not been registered in Orders.`,
    );
  },
  productUnavailable(productId: string): DomainError {
    return Errors.problem(
      "Orders.ProductUnavailable",
      `Product '{${productId}}' is not active in the catalog.`.replace("{", "").replace("}", ""),
    );
  },
  emptyOrder: Errors.problem("Orders.EmptyItems", "An order must contain at least one line item."),
  mixedCurrenciesNotSupported: Errors.problem(
    "Orders.MixedCurrencies",
    "All items in an order must share the same currency.",
  ),
  cannotCancelInStatus(status: OrderStatus): DomainError {
    return Errors.conflict(
      "Orders.CannotCancel",
      `Order in status '${status}' cannot be cancelled.`,
    );
  },
  fulfilmentStarted: Errors.conflict(
    "Orders.FulfilmentStarted",
    "The warehouse has started picking this order, so it can no longer be cancelled.",
  ),
} as const;
