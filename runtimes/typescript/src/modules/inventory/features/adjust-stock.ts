import { InventoryDb } from "../database/inventory-db.js";
import { type Clock, type DomainEventHandler, isValidUuid, Validator } from "../../../common/kernel.js";
import { type IEventBus } from "../../../common/event-bus/events.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { InventoryErrors, type LowStockDetectedDomainEvent } from "../domain/index.js";
import { createLowStockDetectedIntegrationEvent } from "../contracts/low-stock-detected-integration-event.js";
import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { INVENTORY_MODIFY_PERMISSION } from "./permissions.js";

export interface AdjustStockCommand {
  readonly productId: string;
  readonly quantityDelta: number;
  readonly reorderThreshold?: number | null;
  readonly reason: string;
}

export function validateAdjustStock(cmd: AdjustStockCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmptyUuid("ProductId", cmd.productId);
  v.notEmpty("Reason", cmd.reason).maxLength("Reason", cmd.reason, 250);
  return v.errors;
}

export class AdjustStockCommandHandler {
  public constructor(
    private readonly deps: {
  db: InventoryDb;
  clock: Clock;
},
  ) {}

  public async handle(command: AdjustStockCommand): Promise<Result<void>> {
    const failures = validateAdjustStock(command);
    if (failures.length > 0) {
      return Result.fail<void>(Errors.validation(failures));
    }

    return this.deps.db.runInTransaction(async (tx) => {
      const locked = await tx.getByProductIdsForUpdate([command.productId]);
      const item = locked.get(command.productId.toLowerCase());
      if (!item) {
        return Result.fail(InventoryErrors.stockItemNotFound(command.productId));
      }

      const res = item.adjust(
        command.quantityDelta,
        command.reorderThreshold,
        command.reason,
        this.deps.clock(),
      );
      if (res.isFailure) {
        return Result.fail(res.error);
      }

      await tx.updateStockItem(item);
      await tx.insertMovement(res.value);
      return Result.ok();
    });
  }
}

export function createLowStockDetectedDomainEventHandler(deps: {
  eventBus: IEventBus;
}): DomainEventHandler<LowStockDetectedDomainEvent> {
  return {
    handlerName: "Inventory.LowStockDetectedDomainEventHandler",
    eventType: "Inventory.LowStockDetectedDomainEvent",
    async handle(domainEvent: LowStockDetectedDomainEvent): Promise<void> {
      await deps.eventBus.publish(
        createLowStockDetectedIntegrationEvent({
          id: domainEvent.id,
          occurredOnUtc: domainEvent.occurredOnUtc,
          productId: domainEvent.productId,
          sku: domainEvent.sku,
          productName: domainEvent.productName,
          availableQuantity: domainEvent.availableQuantity,
          reorderThreshold: domainEvent.reorderThreshold,
        }),
      );
    },
  };
}

export function registerAdjustStockEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly adjustStockHandler: AdjustStockCommandHandler;
  },
): void {
  router.put(
    "/api/inventory/stock/:productId/adjust",
    requirePermission(INVENTORY_MODIFY_PERMISSION),
    async (c) => {
      const productId = c.req.param("productId");
      if (!isValidUuid(productId)) {
        return c.body(null, 404);
      }

      const bodyResult = await parseJsonBody<{
        quantityDelta?: number;
        reorderThreshold?: number | null;
        reason?: string;
      }>(c, { quantityDelta: "integer", reorderThreshold: "integer?", reason: "string" });
      if (bodyResult.isFailure) {
        return resultProblemResponse(c, bodyResult);
      }

      const b = bodyResult.value;
      const result = await deps.adjustStockHandler.handle({
        productId,
        quantityDelta:
          b.quantityDelta ?? 0,
        reorderThreshold:
          b.reorderThreshold === undefined || b.reorderThreshold === null
            ? null
            : Number(b.reorderThreshold),
        reason: b.reason ?? "",
      });

      if (result.isFailure) {
        return resultProblemResponse(c, result);
      }
      return c.body(null, 204);
    },
  );
}
