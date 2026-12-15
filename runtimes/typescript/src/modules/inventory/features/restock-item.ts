import { InventoryDb } from "../database/inventory-db.js";
import { type Clock, isValidUuid, Validator } from "../../../common/kernel.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { InventoryErrors } from "../domain/index.js";
import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { INVENTORY_MODIFY_PERMISSION } from "./permissions.js";

export interface RestockItemCommand {
  readonly productId: string;
  readonly quantity: number;
  readonly reference: string;
}

export function validateRestockItem(cmd: RestockItemCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmptyUuid("ProductId", cmd.productId);
  v.greaterThan("Quantity", cmd.quantity, 0);
  v.maxLength("Reference", cmd.reference, 250);
  return v.errors;
}

export class RestockItemCommandHandler {
  public constructor(
    private readonly deps: {
  db: InventoryDb;
  clock: Clock;
},
  ) {}

  public async handle(command: RestockItemCommand): Promise<Result<void>> {
    const failures = validateRestockItem(command);
    if (failures.length > 0) {
      return Result.fail<void>(Errors.validation(failures));
    }

    return this.deps.db.runInTransaction(async (tx) => {
      const locked = await tx.getByProductIdsForUpdate([command.productId]);
      const item = locked.get(command.productId.toLowerCase());
      if (!item) {
        return Result.fail(InventoryErrors.stockItemNotFound(command.productId));
      }

      const res = item.restock(command.quantity, command.reference, this.deps.clock());
      if (res.isFailure) {
        return Result.fail(res.error);
      }

      await tx.updateStockItem(item);
      await tx.insertMovement(res.value);
      return Result.ok();
    });
  }
}

export function registerRestockItemEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly restockItemHandler: RestockItemCommandHandler;
  },
): void {
  router.post(
    "/api/inventory/stock/:productId/restock",
    requirePermission(INVENTORY_MODIFY_PERMISSION),
    async (c) => {
      const productId = c.req.param("productId");
      if (!isValidUuid(productId)) {
        return c.body(null, 404);
      }

      const bodyResult = await parseJsonBody<{
        quantity?: number;
        reference?: string | null;
      }>(c, { quantity: "integer", reference: "string" });
      if (bodyResult.isFailure) {
        return resultProblemResponse(c, bodyResult);
      }

      const result = await deps.restockItemHandler.handle({
        productId,
        quantity: bodyResult.value.quantity ?? 0,
        reference: bodyResult.value.reference ?? "",
      });

      if (result.isFailure) {
        return resultProblemResponse(c, result);
      }
      return c.body(null, 204);
    },
  );
}
