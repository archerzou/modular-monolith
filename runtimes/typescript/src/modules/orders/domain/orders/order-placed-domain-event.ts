import type { IDomainEvent } from "../../../../common/domain/index.js";
import type { OrderLineSnapshot } from "./order-line-snapshot.js";

export interface OrderPlacedDomainEvent extends IDomainEvent {
  readonly eventType: "Orders.OrderPlacedDomainEvent";
  readonly orderId: string;
  readonly orderNumber: string;
  readonly customerId: string;
  readonly customerName: string;
  readonly customerEmail: string;
  readonly shippingStreet: string;
  readonly shippingCity: string;
  readonly shippingCountry: string;
  readonly shippingPostalCode: string;
  readonly items: readonly OrderLineSnapshot[];
}
