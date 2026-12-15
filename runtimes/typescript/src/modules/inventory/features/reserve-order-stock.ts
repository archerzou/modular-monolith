import { InventoryDb } from "../database/inventory-db.js";
import { type Clock, type DomainEventHandler, AppError } from "../../../common/kernel.js";
import { type IEventBus, type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import { type OrderStockRejectedDomainEvent, type OrderStockReservedDomainEvent, type ReservedLineSnapshot, type StockItem, type StockMovement, StockReservation } from "../domain/index.js";
import { createOrderStockRejectedIntegrationEvent } from "../contracts/order-stock-rejected-integration-event.js";
import { createOrderStockReservedIntegrationEvent } from "../contracts/order-stock-reserved-integration-event.js";
import type { OrderPlacedIntegrationEvent } from "../../orders/contracts/index.js";

export interface ReserveOrderStockLine {
  readonly productId: string;
  readonly sku: string;
  readonly productName: string;
  readonly quantity: number;
}

export interface ReserveOrderStockCommand {
  readonly customerId?: string | null;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly recipientName: string;
  readonly shippingStreet: string;
  readonly shippingCity: string;
  readonly shippingCountry: string;
  readonly shippingPostalCode: string;
  readonly lines: readonly ReserveOrderStockLine[];
}

/** The width of `rejection_reason` in `inventory.stock_reservations` and `orders.orders`. */
export const MAX_REJECTION_REASON_LENGTH = 1000;

function moreLinesShort(count: number): string {
  return count === 1 ? "1 more line cannot be reserved." : `${count} more lines cannot be reserved.`;
}

/**
 * Joins one sentence per short line. When they do not all fit in MAX_REJECTION_REASON_LENGTH, keeps as many whole
 * sentences as fit and ends with how many lines were left out.
 */
export function describeShortages(shortages: readonly string[]): string {
  const reason = shortages.join(" ");
  if (reason.length <= MAX_REJECTION_REASON_LENGTH) {
    return reason;
  }

  let summary = "";
  let shown = 0;
  for (const shortage of shortages) {
    const separator = summary.length === 0 ? "" : " ";
    const remainder = moreLinesShort(shortages.length - shown - 1);
    if (summary.length + separator.length + shortage.length + 1 + remainder.length > MAX_REJECTION_REASON_LENGTH) {
      break;
    }
    summary += separator + shortage;
    shown++;
  }

  const omitted = shown === 0 ? `${shortages.length} order lines cannot be reserved.` : moreLinesShort(shortages.length - shown);
  return summary.length === 0 ? omitted : `${summary} ${omitted}`;
}

export class ReserveOrderStockCommandHandler {
  public constructor(
    private readonly deps: {
  db: InventoryDb;
  clock: Clock;
},
  ) {}

  public async handle(command: ReserveOrderStockCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      await tx.lockOrder(command.orderId);
      if (await tx.isOrderCancelled(command.orderId)) return Result.ok();
      const existing = await tx.getReservationByOrderId(command.orderId);
      if (existing) {
        return Result.ok();
      }

      const utcNow = this.deps.clock();
      const distinctProductIds = Array.from(
        new Set(command.lines.map((l) => l.productId.toLowerCase())),
      ).sort();

      const lockedItems = await tx.getByProductIdsForUpdate(distinctProductIds);

      const shortages: string[] = [];
      for (const line of command.lines) {
        const stockItem = lockedItems.get(line.productId.toLowerCase());
        if (!stockItem) {
          shortages.push(`SKU '${line.sku}' has not been provisioned in warehouse inventory.`);
          continue;
        }
        if (stockItem.availableQuantity < line.quantity) {
          shortages.push(
            `SKU '${line.sku}' requested ${line.quantity} but only ${stockItem.availableQuantity} available.`,
          );
        }
      }

      if (shortages.length > 0) {
        const rejected = StockReservation.createRejected({
          orderId: command.orderId,
          orderNumber: command.orderNumber,
          recipientName: command.recipientName,
          shippingStreet: command.shippingStreet,
          shippingCity: command.shippingCity,
          shippingCountry: command.shippingCountry,
          shippingPostalCode: command.shippingPostalCode,
          reason: describeShortages(shortages),
          utcNow,
        });
        await tx.insertReservation(rejected);
        return Result.ok();
      }

      const reservedSnapshots: ReservedLineSnapshot[] = [];
      const changedItems = new Set<StockItem>();
      const movements: StockMovement[] = [];
      for (const line of command.lines) {
        const stockItem = lockedItems.get(line.productId.toLowerCase())!;
        const reserveResult = stockItem.reserve(line.quantity, command.orderNumber, utcNow);
        if (reserveResult.isFailure) {
          return Result.fail(reserveResult.error);
        }
        changedItems.add(stockItem);
        movements.push(reserveResult.value);
        reservedSnapshots.push({
          productId: line.productId,
          sku: stockItem.sku,
          productName: stockItem.productName,
          quantity: line.quantity,
        });
      }
      await tx.saveStock([...changedItems], movements);

      const reservation = StockReservation.createReserved({
        customerId: command.customerId ?? null,
        orderId: command.orderId,
        orderNumber: command.orderNumber,
        recipientName: command.recipientName,
        shippingStreet: command.shippingStreet,
        shippingCity: command.shippingCity,
        shippingCountry: command.shippingCountry,
        shippingPostalCode: command.shippingPostalCode,
        items: reservedSnapshots,
        utcNow,
      });

      await tx.insertReservation(reservation);
      return Result.ok();
    });
  }
}

export function createOrderStockReservedDomainEventHandler(deps: {
  eventBus: IEventBus;
}): DomainEventHandler<OrderStockReservedDomainEvent> {
  return {
    handlerName: "Inventory.OrderStockReservedDomainEventHandler",
    eventType: "Inventory.OrderStockReservedDomainEvent",
    async handle(domainEvent: OrderStockReservedDomainEvent): Promise<void> {
      await deps.eventBus.publish(
        createOrderStockReservedIntegrationEvent({
          id: domainEvent.id,
          occurredOnUtc: domainEvent.occurredOnUtc,
          customerId: domainEvent.customerId ?? null,
          orderId: domainEvent.orderId,
          orderNumber: domainEvent.orderNumber,
          recipientName: domainEvent.recipientName,
          shippingStreet: domainEvent.shippingStreet,
          shippingCity: domainEvent.shippingCity,
          shippingCountry: domainEvent.shippingCountry,
          shippingPostalCode: domainEvent.shippingPostalCode,
          reservedItems: domainEvent.reservedItems.map((i) => ({
            productId: i.productId,
            sku: i.sku,
            productName: i.productName,
            quantity: i.quantity,
          })),
        }),
      );
    },
  };
}

export function createOrderStockRejectedDomainEventHandler(deps: {
  eventBus: IEventBus;
}): DomainEventHandler<OrderStockRejectedDomainEvent> {
  return {
    handlerName: "Inventory.OrderStockRejectedDomainEventHandler",
    eventType: "Inventory.OrderStockRejectedDomainEvent",
    async handle(domainEvent: OrderStockRejectedDomainEvent): Promise<void> {
      await deps.eventBus.publish(
        createOrderStockRejectedIntegrationEvent({
          id: domainEvent.id,
          occurredOnUtc: domainEvent.occurredOnUtc,
          orderId: domainEvent.orderId,
          orderNumber: domainEvent.orderNumber,
          reason: domainEvent.reason,
        }),
      );
    },
  };
}

export function createOrderPlacedIntegrationEventHandler(
  handler: ReserveOrderStockCommandHandler,
): IIntegrationEventHandler<OrderPlacedIntegrationEvent> {
  return {
    handlerTypeName: "OrderPlacedIntegrationEventHandler",
    async handle(integrationEvent: OrderPlacedIntegrationEvent): Promise<void> {
      const res = await handler.handle({
        customerId: integrationEvent.customerId ?? null,
          orderId: integrationEvent.orderId,
        orderNumber: integrationEvent.orderNumber,
        recipientName: integrationEvent.customerName,
        shippingStreet: integrationEvent.shippingStreet,
        shippingCity: integrationEvent.shippingCity,
        shippingCountry: integrationEvent.shippingCountry,
        shippingPostalCode: integrationEvent.shippingPostalCode,
        lines: integrationEvent.items.map((i) => ({
          productId: i.productId,
          sku: i.sku,
          productName: i.productName,
          quantity: i.quantity,
        })),
      });
      if (res.isFailure) {
        throw new AppError("ReserveOrderStockCommand", res.error);
      }
    },
  };
}
