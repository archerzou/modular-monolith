import { InventoryDb } from "../database/inventory-db.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { InventoryErrors, PurchaseOrderErrors, receivePurchaseOrder } from "../domain/index.js";
import { type Clock, isValidUuid, Validator } from "../../../common/kernel.js";
import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { INVENTORY_MODIFY_PERMISSION } from "./permissions.js";

export interface ReceivePurchaseOrderCommand {
  readonly id: string;
  readonly receiptReference: string;
  readonly quantity: number;
}

export function validateReceivePurchaseOrder(command: ReceivePurchaseOrderCommand): readonly DomainError[] {
  const v = new Validator();
  const reference = (command.receiptReference ?? "").trim();
  v.between("Quantity", command.quantity, 1, 1_000_000);
  v.notEmpty("ReceiptReference", reference).maxLength("ReceiptReference", reference, 100);
  return v.errors;
}

export class ReceivePurchaseOrderCommandHandler {
  public constructor(
    private readonly deps: {
  db: InventoryDb;
  clock: Clock;
},
  ) {}

  public async handle(command: ReceivePurchaseOrderCommand): Promise<Result<void>> {
    const failures = validateReceivePurchaseOrder(command);
    if (failures.length > 0) {
      return Result.fail<void>(Errors.validation(failures));
    }

    return this.deps.db.runInTransaction(async (tx) => {
      const order = await tx.getPurchaseOrderForUpdate(command.id);
      if (!order) return Result.fail(PurchaseOrderErrors.notFound);
      const reference = command.receiptReference.trim();
      const previous = await tx.getReceiptQuantity(order.id, reference);
      if (previous !== null) {
        return previous === command.quantity ? Result.ok() : Result.fail(PurchaseOrderErrors.duplicateReference);
      }

      const now = this.deps.clock();
      const updated = receivePurchaseOrder(order, command.quantity, now);
      if (updated.isFailure) return updated;
      const items = await tx.getByProductIdsForUpdate([order.productId]);
      const item = items.get(order.productId);
      if (!item) return Result.fail(InventoryErrors.stockItemNotFound(order.productId));
      if (item.isDiscontinued) return Result.fail(PurchaseOrderErrors.discontinued);
      if (item.quantityOnHand > 2_147_483_647 - command.quantity) {
        return Result.fail(PurchaseOrderErrors.stockCapacityExceeded);
      }
      const movement = item.restock(command.quantity, reference, now);
      if (movement.isFailure) return movement;

      await tx.insertReceipt(order.id, reference, command.quantity);
      await tx.updatePurchaseOrder(updated.value);
      await tx.updateStockItem(item);
      await tx.insertMovement(movement.value);
      return Result.ok();
    });
  }
}

export function registerReceivePurchaseOrderEndpoint(
  router: Hono<AppHttpEnv>,
  handler: ReceivePurchaseOrderCommandHandler,
): void {
  router.post("/api/inventory/purchase-orders/:id/receive", requirePermission(INVENTORY_MODIFY_PERMISSION), async (c) => {
    const id = c.req.param("id");
    if (!isValidUuid(id)) return c.body(null, 404);
    const body = await parseJsonBody<{ receiptReference: string; quantity: number }>(c, { receiptReference: "string", quantity: "integer" });
    if (body.isFailure) return resultProblemResponse(c, body);
    const result = await handler.handle({ ...body.value, id });
    if (result.isFailure) return resultProblemResponse(c, result);
    return c.body(null, 204);
  });
}
