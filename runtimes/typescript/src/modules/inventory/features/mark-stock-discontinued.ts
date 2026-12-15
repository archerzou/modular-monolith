import { InventoryDb } from "../database/inventory-db.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import type { ProductDiscontinuedIntegrationEvent } from "../../catalog/contracts/index.js";

export interface MarkStockDiscontinuedCommand {
  readonly productId: string;
}

export class MarkStockDiscontinuedCommandHandler {
  public constructor(
    private readonly deps: {
  db: InventoryDb;
  clock: Clock;
},
  ) {}

  public async handle(command: MarkStockDiscontinuedCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      await tx.lockProduct(command.productId);
      // Recorded even without a stock item: the published event may be handled after this one.
      await tx.recordDiscontinuation(command.productId);
      const locked = await tx.getByProductIdsForUpdate([command.productId]);
      const item = locked.get(command.productId.toLowerCase());
      if (!item) {
        return Result.ok();
      }
      item.markDiscontinued(this.deps.clock());
      await tx.updateStockItem(item);
      return Result.ok();
    });
  }
}

export function createProductDiscontinuedIntegrationEventHandler(
  handler: MarkStockDiscontinuedCommandHandler,
): IIntegrationEventHandler<ProductDiscontinuedIntegrationEvent> {
  return {
    handlerTypeName: "ProductDiscontinuedIntegrationEventHandler",
    async handle(integrationEvent: ProductDiscontinuedIntegrationEvent): Promise<void> {
      const res = await handler.handle({ productId: integrationEvent.productId });
      if (res.isFailure) {
        throw new AppError("MarkStockDiscontinuedCommand", res.error);
      }
    },
  };
}
