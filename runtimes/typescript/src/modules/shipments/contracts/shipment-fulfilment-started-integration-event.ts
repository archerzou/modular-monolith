import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

/** Tells Orders the warehouse started work on a shipment, so its order can no longer be cancelled. */
export interface ShipmentFulfilmentStartedIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "ShipmentFulfilmentStartedIntegrationEvent";
  readonly shipmentId: string;
  readonly shipmentNumber: string;
  readonly orderId: string;
}

export function createShipmentFulfilmentStartedIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  shipmentId: string;
  shipmentNumber: string;
  orderId: string;
}): ShipmentFulfilmentStartedIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "ShipmentFulfilmentStartedIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    shipmentId: params.shipmentId,
    shipmentNumber: params.shipmentNumber,
    orderId: params.orderId,
  };
}
