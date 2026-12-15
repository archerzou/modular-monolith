import { InventoryDb } from "../database/inventory-db.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import type { StockItem, StockMovement } from "../domain/index.js";
import type { OrderCancelledIntegrationEvent } from "../../orders/contracts/index.js";

export interface ReleaseOrderStockCommand {
  readonly orderId: string;
  readonly orderNumber: string;
}

export class ReleaseOrderStockCommandHandler {
  public constructor(
    private readonly deps: {
  db: InventoryDb;
  clock: Clock;
},
  ) {}

  public async handle(command: ReleaseOrderStockCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      await tx.lockOrder(command.orderId);
      await tx.recordCancellation(command.orderId);
      const reservation = await tx.getReservationByOrderId(command.orderId);
      if (!reservation || reservation.status !== "Reserved") {
        return Result.ok();
      }

      const utcNow = this.deps.clock();
      const productIds = Array.from(
        new Set(reservation.lines.map((l) => l.productId.toLowerCase())),
      ).sort();
      const lockedItems = await tx.getByProductIdsForUpdate(productIds);

      if (!reservation.markReleased(utcNow)) {
        return Result.ok();
      }

      const changedItems = new Set<StockItem>();
      const movements: StockMovement[] = [];
      for (const line of reservation.lines) {
        const stockItem = lockedItems.get(line.productId.toLowerCase());
        if (stockItem) {
          movements.push(stockItem.releaseReservation(line.quantity, command.orderNumber, utcNow));
          changedItems.add(stockItem);
        }
      }
      await tx.saveStock([...changedItems], movements);

      await tx.updateReservation(reservation);
      return Result.ok();
    });
  }
}

export function createInventoryOrderCancelledIntegrationEventHandler(
  handler: ReleaseOrderStockCommandHandler,
): IIntegrationEventHandler<OrderCancelledIntegrationEvent> {
  return {
    handlerTypeName: "OrderCancelledIntegrationEventHandler",
    async handle(integrationEvent: OrderCancelledIntegrationEvent): Promise<void> {
      const res = await handler.handle({
        orderId: integrationEvent.orderId,
        orderNumber: integrationEvent.orderNumber,
      });
      if (res.isFailure) {
        throw new AppError("ReleaseOrderStockCommand", res.error);
      }
    },
  };
}
