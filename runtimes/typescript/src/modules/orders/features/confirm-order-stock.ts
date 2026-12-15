import { OrdersDb } from "../database/orders-db.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import type { OrderStockReservedIntegrationEvent } from "../../inventory/contracts/index.js";

export interface ConfirmOrderStockCommand {
  readonly orderId: string;
}

export class ConfirmOrderStockCommandHandler {
  public constructor(
    private readonly deps: {
  db: OrdersDb;
  clock: Clock;
},
  ) {}

  public async handle(command: ConfirmOrderStockCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      const order = await tx.getOrder(command.orderId);
      if (!order) {
        return Result.ok();
      }
      order.confirmStock(this.deps.clock());
      await tx.updateOrder(order);
      return Result.ok();
    });
  }
}

export function createOrdersOrderStockReservedIntegrationEventHandler(
  handler: ConfirmOrderStockCommandHandler,
): IIntegrationEventHandler<OrderStockReservedIntegrationEvent> {
  return {
    handlerTypeName: "OrderStockReservedIntegrationEventHandler",
    async handle(integrationEvent: OrderStockReservedIntegrationEvent): Promise<void> {
      const res = await handler.handle({ orderId: integrationEvent.orderId });
      if (res.isFailure) {
        throw new AppError("ConfirmOrderStockCommand", res.error);
      }
    },
  };
}
