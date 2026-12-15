import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

export interface ShipmentDispatchedIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "ShipmentDispatchedIntegrationEvent";
  readonly shipmentId: string;
  readonly shipmentNumber: string;
  readonly orderId: string;
  readonly carrier: string;
  readonly trackingCode: string;
}

export function createShipmentDispatchedIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  shipmentId: string;
  shipmentNumber: string;
  orderId: string;
  carrier: string;
  trackingCode: string;
}): ShipmentDispatchedIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "ShipmentDispatchedIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    shipmentId: params.shipmentId,
    shipmentNumber: params.shipmentNumber,
    orderId: params.orderId,
    carrier: params.carrier,
    trackingCode: params.trackingCode,
  };
}
