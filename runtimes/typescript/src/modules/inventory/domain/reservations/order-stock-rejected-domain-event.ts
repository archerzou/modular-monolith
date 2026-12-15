import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface OrderStockRejectedDomainEvent extends IDomainEvent {
  readonly eventType: "Inventory.OrderStockRejectedDomainEvent";
  readonly orderId: string;
  readonly orderNumber: string;
  readonly reason: string;
}
