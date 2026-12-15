import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

export interface OrderCancelledIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "OrderCancelledIntegrationEvent";
  readonly orderId: string;
  readonly orderNumber: string;
  readonly reason: string;
}

export function createOrderCancelledIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  orderId: string;
  orderNumber: string;
  reason: string;
}): OrderCancelledIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "OrderCancelledIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    orderId: params.orderId,
    orderNumber: params.orderNumber,
    reason: params.reason,
  };
}
