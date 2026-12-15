import { InventoryDb } from "../database/inventory-db.js";
import { type Clock, Validator } from "../../../common/kernel.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { InventoryErrors, openPurchaseOrder, PurchaseOrderErrors } from "../domain/index.js";
import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { INVENTORY_MODIFY_PERMISSION } from "./permissions.js";

export interface CreatePurchaseOrderCommand {
  readonly productId: string;
  readonly supplier: string;
  readonly quantity: number;
}

export function validateCreatePurchaseOrder(command: CreatePurchaseOrderCommand): readonly DomainError[] {
  const v = new Validator();
  const supplier = (command.supplier ?? "").trim();
  v.notEmptyUuid("ProductId", command.productId);
  v.notEmpty("Supplier", supplier).maxLength("Supplier", supplier, 120);
  v.between("Quantity", command.quantity, 1, 1_000_000);
  return v.errors;
}

export class CreatePurchaseOrderCommandHandler {
  public constructor(
    private readonly deps: {
  db: InventoryDb;
  clock: Clock;
},
  ) {}

  public async handle(command: CreatePurchaseOrderCommand): Promise<Result<string>> {
    const failures = validateCreatePurchaseOrder(command);
    if (failures.length > 0) {
      return Result.fail<string>(Errors.validation(failures));
    }

    return this.deps.db.runInTransaction(async (tx) => {
      const items = await tx.getByProductIdsForUpdate([command.productId]);
      const item = items.get(command.productId.toLowerCase());
      if (!item) return Result.fail(InventoryErrors.stockItemNotFound(command.productId));
      if (item.isDiscontinued) return Result.fail(PurchaseOrderErrors.discontinued);
      const order = openPurchaseOrder(item.productId, command.supplier, command.quantity, this.deps.clock());
      if (order.isFailure) return order;
      await tx.insertPurchaseOrder(order.value);
      return Result.ok(order.value.id);
    });
  }
}

export function registerCreatePurchaseOrderEndpoint(
  router: Hono<AppHttpEnv>,
  handler: CreatePurchaseOrderCommandHandler,
): void {
  router.post("/api/inventory/purchase-orders", requirePermission(INVENTORY_MODIFY_PERMISSION), async (c) => {
    const body = await parseJsonBody<{ productId: string; supplier: string; quantity: number }>(c, { productId: "uuid", supplier: "string", quantity: "integer" });
    if (body.isFailure) return resultProblemResponse(c, body);
    const result = await handler.handle(body.value);
    if (result.isFailure) return resultProblemResponse(c, result);
    return c.json({ purchaseOrderId: result.value }, 201);
  });
}
