import { Errors, newUuid, Result } from "../../../../common/domain/index.js";

export type PurchaseOrderStatus = "Open" | "PartiallyReceived" | "Received" | "Cancelled";

export interface PurchaseOrder {
  readonly id: string;
  readonly productId: string;
  readonly supplier: string;
  readonly orderedQuantity: number;
  readonly receivedQuantity: number;
  readonly status: PurchaseOrderStatus;
  readonly createdAtUtc: Date;
  readonly updatedAtUtc: Date;
}

export const PurchaseOrderErrors = {
  invalidOrder: Errors.problem("Inventory.InvalidPurchaseOrder", "A supplier and a valid order quantity are required."),
  invalidReceipt: Errors.problem("Inventory.InvalidReceipt", "A valid receipt quantity is required."),
  notFound: Errors.notFound("Inventory.PurchaseOrderNotFound", "Purchase order was not found."),
  discontinued: Errors.conflict("Inventory.ProductDiscontinued", "This product is discontinued."),
  closed: Errors.conflict("Inventory.PurchaseOrderClosed", "The purchase order is closed."),
  overReceipt: Errors.conflict("Inventory.OverReceipt", "Quantity exceeds the outstanding balance."),
  duplicateReference: Errors.conflict("Inventory.ReceiptConflict", "This receipt reference was used for a different quantity."),
  stockCapacityExceeded: Errors.conflict("Inventory.StockCapacityExceeded", "Receipt would exceed stock capacity."),
};

export function validOrderQuantity(quantity: number): boolean {
  return Number.isInteger(quantity) && quantity > 0 && quantity <= 1_000_000;
}

export function validSupplier(supplier: unknown): boolean {
  if (typeof supplier !== "string") return false;
  const length = [...supplier.trim()].length;
  return length > 0 && length <= 120;
}

export function openPurchaseOrder(productId: string, supplier: string, quantity: number, now: Date): Result<PurchaseOrder> {
  if (!validOrderQuantity(quantity) || !validSupplier(supplier)) {
    return Result.fail(PurchaseOrderErrors.invalidOrder);
  }
  return Result.ok({
    id: newUuid(),
    productId,
    supplier: supplier.trim(),
    orderedQuantity: quantity,
    receivedQuantity: 0,
    status: "Open",
    createdAtUtc: now,
    updatedAtUtc: now,
  });
}

export function receivePurchaseOrder(order: PurchaseOrder, quantity: number, now: Date): Result<PurchaseOrder> {
  if (order.status === "Received" || order.status === "Cancelled") {
    return Result.fail(PurchaseOrderErrors.closed);
  }
  if (!validOrderQuantity(quantity)) return Result.fail(PurchaseOrderErrors.invalidReceipt);
  if (quantity > order.orderedQuantity - order.receivedQuantity) {
    return Result.fail(PurchaseOrderErrors.overReceipt);
  }
  const receivedQuantity = order.receivedQuantity + quantity;
  return Result.ok({
    ...order, receivedQuantity, updatedAtUtc: now,
    status: receivedQuantity === order.orderedQuantity ? "Received" : "PartiallyReceived",
  });
}

export function cancelPurchaseOrder(order: PurchaseOrder, now: Date): Result<PurchaseOrder> {
  if (order.status === "Received") return Result.fail(PurchaseOrderErrors.closed);
  if (order.status === "Cancelled") return Result.ok(order);
  return Result.ok({ ...order, status: "Cancelled", updatedAtUtc: now });
}
