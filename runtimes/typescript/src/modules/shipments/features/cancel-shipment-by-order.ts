import { ShipmentsDb } from "../database/shipments-db.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import type { OrderCancelledIntegrationEvent } from "../../orders/contracts/index.js";

export interface CancelShipmentByOrderCommand {
  readonly orderId: string;
}

export class CancelShipmentByOrderCommandHandler {
  public constructor(
    private readonly deps: {
  db: ShipmentsDb;
  clock: Clock;
},
  ) {}

  public async handle(command: CancelShipmentByOrderCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      await tx.lockOrder(command.orderId);
      await tx.recordCancellation(command.orderId);
      const shipment = await tx.getShipmentByOrderId(command.orderId);
      if (!shipment) {
        return Result.ok();
      }
      const res = shipment.cancelBeforeDispatch(this.deps.clock());
      if (res.isFailure) {
        // Preserve warehouse integrity if already dispatched/delivered
        return Result.ok();
      }
      await tx.updateShipment(shipment);
      return Result.ok();
    });
  }
}

export function createShipmentsOrderCancelledIntegrationEventHandler(
  handler: CancelShipmentByOrderCommandHandler,
): IIntegrationEventHandler<OrderCancelledIntegrationEvent> {
  return {
    handlerTypeName: "OrderCancelledIntegrationEventHandler",
    async handle(integrationEvent: OrderCancelledIntegrationEvent): Promise<void> {
      const res = await handler.handle({ orderId: integrationEvent.orderId });
      if (res.isFailure) {
        throw new AppError("CancelShipmentByOrderCommand", res.error);
      }
    },
  };
}
