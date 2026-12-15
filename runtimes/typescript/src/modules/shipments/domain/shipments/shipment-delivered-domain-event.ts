import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface ShipmentDeliveredDomainEvent extends IDomainEvent {
  readonly eventType: "Shipments.ShipmentDeliveredDomainEvent";
  readonly shipmentId: string;
  readonly shipmentNumber: string;
  readonly orderId: string;
  readonly deliveredAtUtc: Date;
}
