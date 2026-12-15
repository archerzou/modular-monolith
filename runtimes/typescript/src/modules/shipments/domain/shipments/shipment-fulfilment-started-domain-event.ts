import type { IDomainEvent } from "../../../../common/domain/index.js";

/** Raised when the warehouse first moves a shipment out of `Pending`. */
export interface ShipmentFulfilmentStartedDomainEvent extends IDomainEvent {
  readonly eventType: "Shipments.ShipmentFulfilmentStartedDomainEvent";
  readonly shipmentId: string;
  readonly shipmentNumber: string;
  readonly orderId: string;
}
