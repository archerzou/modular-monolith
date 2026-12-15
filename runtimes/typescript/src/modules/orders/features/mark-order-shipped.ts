import { OrdersDb } from "../database/orders-db.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import type { ShipmentDispatchedIntegrationEvent } from "../../shipments/contracts/index.js";

export interface MarkOrderShippedCommand {
  readonly orderId: string;
  readonly carrier: string;
  readonly trackingCode: string;
}

export class MarkOrderShippedCommandHandler {
  public constructor(
    private readonly deps: {
  db: OrdersDb;
  clock: Clock;
},
  ) {}

  public async handle(command: MarkOrderShippedCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      const order = await tx.getOrder(command.orderId);
      if (!order) {
        return Result.ok();
      }
      order.markShipped(command.carrier, command.trackingCode, this.deps.clock());
      await tx.updateOrder(order);
      return Result.ok();
    });
  }
}

export function createOrdersShipmentDispatchedIntegrationEventHandler(
  handler: MarkOrderShippedCommandHandler,
): IIntegrationEventHandler<ShipmentDispatchedIntegrationEvent> {
  return {
    handlerTypeName: "ShipmentDispatchedIntegrationEventHandler",
    async handle(integrationEvent: ShipmentDispatchedIntegrationEvent): Promise<void> {
      const res = await handler.handle({
        orderId: integrationEvent.orderId,
        carrier: integrationEvent.carrier,
        trackingCode: integrationEvent.trackingCode,
      });
      if (res.isFailure) {
        throw new AppError("MarkOrderShippedCommand", res.error);
      }
    },
  };
}
