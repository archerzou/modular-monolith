import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface ShipmentDispatchedDomainEvent extends IDomainEvent {
  readonly eventType: "Shipments.ShipmentDispatchedDomainEvent";
  readonly shipmentId: string;
  readonly shipmentNumber: string;
  readonly orderId: string;
  readonly carrier: string;
  readonly trackingCode: string;
}
