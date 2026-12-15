import { InventoryDb } from "../database/inventory-db.js";
import { type Clock, isValidUuid } from "../../../common/kernel.js";
import { Result } from "../../../common/domain/index.js";
import { cancelPurchaseOrder, PurchaseOrderErrors } from "../domain/index.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { INVENTORY_MODIFY_PERMISSION } from "./permissions.js";

export interface CancelPurchaseOrderCommand {
  readonly id: string;
}

export class CancelPurchaseOrderCommandHandler {
  public constructor(
    private readonly deps: {
  db: InventoryDb;
  clock: Clock;
},
  ) {}

  public async handle(command: CancelPurchaseOrderCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      const order = await tx.getPurchaseOrderForUpdate(command.id);
      if (!order) return Result.fail(PurchaseOrderErrors.notFound);
      const updated = cancelPurchaseOrder(order, this.deps.clock());
      if (updated.isFailure) return updated;
      if (order.status !== "Cancelled") await tx.updatePurchaseOrder(updated.value);
      return Result.ok();
    });
  }
}

export function registerCancelPurchaseOrderEndpoint(
  router: Hono<AppHttpEnv>,
  handler: CancelPurchaseOrderCommandHandler,
): void {
  router.post("/api/inventory/purchase-orders/:id/cancel", requirePermission(INVENTORY_MODIFY_PERMISSION), async (c) => {
    const id = c.req.param("id");
    if (!isValidUuid(id)) return c.body(null, 404);
    const result = await handler.handle({ id });
    if (result.isFailure) return resultProblemResponse(c, result);
    return c.body(null, 204);
  });
}
