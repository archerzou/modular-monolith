import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

export interface OrderStockRejectedIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "OrderStockRejectedIntegrationEvent";
  readonly orderId: string;
  readonly orderNumber: string;
  readonly reason: string;
}

export function createOrderStockRejectedIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  orderId: string;
  orderNumber: string;
  reason: string;
}): OrderStockRejectedIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "OrderStockRejectedIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    orderId: params.orderId,
    orderNumber: params.orderNumber,
    reason: params.reason,
  };
}
