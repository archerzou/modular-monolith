import { OrdersDb } from "../database/orders-db.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import type { OrderStockRejectedIntegrationEvent } from "../../inventory/contracts/index.js";

export interface RejectOrderStockCommand {
  readonly orderId: string;
  readonly reason: string;
}

export class RejectOrderStockCommandHandler {
  public constructor(
    private readonly deps: {
  db: OrdersDb;
  clock: Clock;
},
  ) {}

  public async handle(command: RejectOrderStockCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      const order = await tx.getOrder(command.orderId);
      if (!order) {
        return Result.ok();
      }
      order.rejectNoStock(command.reason, this.deps.clock());
      await tx.updateOrder(order);
      return Result.ok();
    });
  }
}

export function createOrdersOrderStockRejectedIntegrationEventHandler(
  handler: RejectOrderStockCommandHandler,
): IIntegrationEventHandler<OrderStockRejectedIntegrationEvent> {
  return {
    handlerTypeName: "OrderStockRejectedIntegrationEventHandler",
    async handle(integrationEvent: OrderStockRejectedIntegrationEvent): Promise<void> {
      const res = await handler.handle({
        orderId: integrationEvent.orderId,
        reason: integrationEvent.reason,
      });
      if (res.isFailure) {
        throw new AppError("RejectOrderStockCommand", res.error);
      }
    },
  };
}
