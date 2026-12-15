import { type DomainError, Errors } from "../../../../common/domain/index.js";

export const InventoryErrors = {
  stockItemNotFound(productId: string): DomainError {
    return Errors.notFound(
      "Inventory.StockItemNotFound",
      `Stock item for product '${productId}' was not found.`,
    );
  },
  reservationNotFound(orderId: string): DomainError {
    return Errors.notFound(
      "Inventory.ReservationNotFound",
      `Stock reservation for order '${orderId}' was not found.`,
    );
  },
  invalidQuantity: Errors.problem("Inventory.InvalidQuantity", "Stock quantity must be positive."),
  discontinuedRestockForbidden: Errors.problem(
    "Inventory.DiscontinuedProduct",
    "Cannot restock a discontinued product.",
  ),
  insufficientStock(sku: string, requested: number, available: number): DomainError {
    return Errors.conflict(
      "Inventory.InsufficientStock",
      `Insufficient available stock for SKU '${sku}': requested ${requested}, available ${available}.`,
    );
  },
  negativeOnHandResult: Errors.problem(
    "Inventory.NegativeOnHand",
    "Stock adjustment cannot reduce available stock below zero.",
  ),
} as const;
