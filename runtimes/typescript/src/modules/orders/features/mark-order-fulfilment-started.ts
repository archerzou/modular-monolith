import { OrdersDb } from "../database/orders-db.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import type { ShipmentFulfilmentStartedIntegrationEvent } from "../../shipments/contracts/index.js";

export interface MarkOrderFulfilmentStartedCommand {
  readonly orderId: string;
}

/** Records under the order's row lock that the warehouse started, so a later cancellation is refused. */
export class MarkOrderFulfilmentStartedCommandHandler {
  public constructor(
    private readonly deps: {
      db: OrdersDb;
      clock: Clock;
    },
  ) {}

  public async handle(command: MarkOrderFulfilmentStartedCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      const order = await tx.getOrder(command.orderId);
      if (!order) {
        return Result.ok();
      }
      order.markFulfilmentStarted(this.deps.clock());
      await tx.updateOrder(order);
      return Result.ok();
    });
  }
}

export function createShipmentFulfilmentStartedIntegrationEventHandler(
  handler: MarkOrderFulfilmentStartedCommandHandler,
): IIntegrationEventHandler<ShipmentFulfilmentStartedIntegrationEvent> {
  return {
    handlerTypeName: "ShipmentFulfilmentStartedIntegrationEventHandler",
    async handle(integrationEvent: ShipmentFulfilmentStartedIntegrationEvent): Promise<void> {
      const res = await handler.handle({ orderId: integrationEvent.orderId });
      if (res.isFailure) {
        throw new AppError("MarkOrderFulfilmentStartedCommand", res.error);
      }
    },
  };
}
