import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

export interface ShipmentDeliveredIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "ShipmentDeliveredIntegrationEvent";
  readonly shipmentId: string;
  readonly shipmentNumber: string;
  readonly orderId: string;
  readonly deliveredAtUtc: Date;
}

export function createShipmentDeliveredIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  shipmentId: string;
  shipmentNumber: string;
  orderId: string;
  deliveredAtUtc: Date;
}): ShipmentDeliveredIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "ShipmentDeliveredIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    shipmentId: params.shipmentId,
    shipmentNumber: params.shipmentNumber,
    orderId: params.orderId,
    deliveredAtUtc: params.deliveredAtUtc,
  };
}
