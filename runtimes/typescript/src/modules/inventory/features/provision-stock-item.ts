import { InventoryDb } from "../database/inventory-db.js";
import { type Clock, AppError, Validator } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { StockItem } from "../domain/index.js";
import type { ProductPublishedIntegrationEvent } from "../../catalog/contracts/index.js";
import type { DemoOpeningStock } from "./demo-opening-stock.js";

export interface ProvisionStockItemCommand {
  readonly productId: string;
  readonly sku: string;
  readonly productName: string;
  readonly initialQuantity: number;
  readonly reorderThreshold: number;
}

export function validateProvisionStockItem(cmd: ProvisionStockItemCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmptyUuid("ProductId", cmd.productId);
  v.notEmpty("Sku", cmd.sku);
  v.notEmpty("ProductName", cmd.productName);
  v.greaterThanOrEqual("InitialQuantity", cmd.initialQuantity, 0);
  v.greaterThanOrEqual("ReorderThreshold", cmd.reorderThreshold, 0);
  return v.errors;
}

export class ProvisionStockItemCommandHandler {
  public constructor(
    private readonly deps: {
  db: InventoryDb;
  clock: Clock;
},
  ) {}

  public async handle(command: ProvisionStockItemCommand): Promise<Result<void>> {
    const failures = validateProvisionStockItem(command);
    if (failures.length > 0) {
      return Result.fail<void>(Errors.validation(failures));
    }

    return this.deps.db.runInTransaction(async (tx) => {
      await tx.lockProduct(command.productId);
      const existing = await tx.getByProductId(command.productId);
      if (existing) {
        return Result.ok();
      }

      const utcNow = this.deps.clock();
      const { item, initialMovement } = StockItem.provision({
        productId: command.productId,
        sku: command.sku,
        productName: command.productName,
        initialQuantity: command.initialQuantity,
        reorderThreshold: command.reorderThreshold,
        utcNow,
      });
      // The discontinued event was handled before this one.
      if (await tx.isProductDiscontinued(command.productId)) {
        item.markDiscontinued(utcNow);
      }

      await tx.insertStockItem(item);
      if (initialMovement) {
        await tx.insertMovement(initialMovement);
      }
      return Result.ok();
    });
  }
}

export function createProductPublishedIntegrationEventHandler(
  handler: ProvisionStockItemCommandHandler,
  openingStock: DemoOpeningStock,
): IIntegrationEventHandler<ProductPublishedIntegrationEvent> {
  return {
    handlerTypeName: "ProductPublishedIntegrationEventHandler",
    async handle(integrationEvent: ProductPublishedIntegrationEvent): Promise<void> {
      const opening = openingStock.for(integrationEvent.sku);
      const res = await handler.handle({
        productId: integrationEvent.productId,
        sku: integrationEvent.sku,
        productName: integrationEvent.name,
        initialQuantity: opening.quantity,
        reorderThreshold: opening.reorderThreshold,
      });
      if (res.isFailure) {
        throw new AppError("ProvisionStockItemCommand", res.error);
      }
    },
  };
}
