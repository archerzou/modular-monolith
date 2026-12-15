import { OrdersDb } from "../database/orders-db.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import type { ShipmentDeliveredIntegrationEvent } from "../../shipments/contracts/index.js";

export interface MarkOrderDeliveredCommand {
  readonly orderId: string;
}

export class MarkOrderDeliveredCommandHandler {
  public constructor(
    private readonly deps: {
  db: OrdersDb;
  clock: Clock;
},
  ) {}

  public async handle(command: MarkOrderDeliveredCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      const order = await tx.getOrder(command.orderId);
      if (!order) {
        return Result.ok();
      }
      order.markDelivered(this.deps.clock());
      await tx.updateOrder(order);
      return Result.ok();
    });
  }
}

export function createOrdersShipmentDeliveredIntegrationEventHandler(
  handler: MarkOrderDeliveredCommandHandler,
): IIntegrationEventHandler<ShipmentDeliveredIntegrationEvent> {
  return {
    handlerTypeName: "ShipmentDeliveredIntegrationEventHandler",
    async handle(integrationEvent: ShipmentDeliveredIntegrationEvent): Promise<void> {
      const res = await handler.handle({ orderId: integrationEvent.orderId });
      if (res.isFailure) {
        throw new AppError("MarkOrderDeliveredCommand", res.error);
      }
    },
  };
}
