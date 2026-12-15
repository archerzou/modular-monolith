import { ShipmentsDb } from "../database/shipments-db.js";
import { Shipment, type ShipmentItemInput } from "../domain/index.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import type { OrderStockReservedIntegrationEvent } from "../../inventory/contracts/index.js";

export interface CreateShipmentForOrderCommand {
  readonly customerId?: string | null;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly recipientName: string;
  readonly shippingStreet: string;
  readonly shippingCity: string;
  readonly shippingCountry: string;
  readonly shippingPostalCode: string;
  readonly items: readonly ShipmentItemInput[];
}

const EMPTY_UUID = "00000000-0000-0000-0000-000000000000";

export class CreateShipmentForOrderCommandHandler {
  public constructor(
    private readonly deps: {
  db: ShipmentsDb;
  clock: Clock;
},
  ) {}

  public async handle(command: CreateShipmentForOrderCommand): Promise<Result<string>> {
    return this.deps.db.runInTransaction(async (tx) => {
      await tx.lockOrder(command.orderId);
      if (await tx.isOrderCancelled(command.orderId)) {
        return Result.ok(EMPTY_UUID);
      }
      const existing = await tx.getShipmentByOrderId(command.orderId);
      if (existing) {
        return Result.ok(existing.id);
      }

      const shipment = Shipment.create({
        orderId: command.orderId,
        orderNumber: command.orderNumber,
        recipientName: command.recipientName,
        shippingStreet: command.shippingStreet,
        shippingCity: command.shippingCity,
        shippingCountry: command.shippingCountry,
        shippingPostalCode: command.shippingPostalCode,
        items: command.items,
        utcNow: this.deps.clock(),
      });

      await tx.insertShipment(shipment, command.customerId ?? null);
      return Result.ok(shipment.id);
    });
  }
}

export function createShipmentsOrderStockReservedIntegrationEventHandler(
  handler: CreateShipmentForOrderCommandHandler,
): IIntegrationEventHandler<OrderStockReservedIntegrationEvent> {
  return {
    handlerTypeName: "OrderStockReservedIntegrationEventHandler",
    async handle(integrationEvent: OrderStockReservedIntegrationEvent): Promise<void> {
      const res = await handler.handle({
        customerId: integrationEvent.customerId ?? null,
          orderId: integrationEvent.orderId,
        orderNumber: integrationEvent.orderNumber,
        recipientName: integrationEvent.recipientName,
        shippingStreet: integrationEvent.shippingStreet,
        shippingCity: integrationEvent.shippingCity,
        shippingCountry: integrationEvent.shippingCountry,
        shippingPostalCode: integrationEvent.shippingPostalCode,
        items: integrationEvent.reservedItems.map((i) => ({
          productId: i.productId,
          sku: i.sku,
          productName: i.productName,
          quantity: i.quantity,
        })),
      });
      if (res.isFailure) {
        throw new AppError("CreateShipmentForOrderCommand", res.error);
      }
    },
  };
}
