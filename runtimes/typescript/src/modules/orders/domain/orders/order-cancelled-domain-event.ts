import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface OrderCancelledDomainEvent extends IDomainEvent {
  readonly eventType: "Orders.OrderCancelledDomainEvent";
  readonly orderId: string;
  readonly orderNumber: string;
  readonly reason: string;
}
