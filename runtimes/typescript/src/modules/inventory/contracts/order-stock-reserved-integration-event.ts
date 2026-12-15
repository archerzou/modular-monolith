import type { IIntegrationEvent } from "../../../common/event-bus/events.js";
import type { ReservedOrderLineContract } from "./reserved-order-line-contract.js";

export interface OrderStockReservedIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "OrderStockReservedIntegrationEvent";
  readonly customerId?: string | null;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly recipientName: string;
  readonly shippingStreet: string;
  readonly shippingCity: string;
  readonly shippingCountry: string;
  readonly shippingPostalCode: string;
  readonly reservedItems: readonly ReservedOrderLineContract[];
}

export function createOrderStockReservedIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  customerId?: string | null;
  orderId: string;
  orderNumber: string;
  recipientName: string;
  shippingStreet: string;
  shippingCity: string;
  shippingCountry: string;
  shippingPostalCode: string;
  reservedItems: readonly ReservedOrderLineContract[];
}): OrderStockReservedIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "OrderStockReservedIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    customerId: params.customerId ?? null,
    orderId: params.orderId,
    orderNumber: params.orderNumber,
    recipientName: params.recipientName,
    shippingStreet: params.shippingStreet,
    shippingCity: params.shippingCity,
    shippingCountry: params.shippingCountry,
    shippingPostalCode: params.shippingPostalCode,
    reservedItems: params.reservedItems,
  };
}
