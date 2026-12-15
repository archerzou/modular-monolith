import type { IDomainEvent } from "../../../../common/domain/index.js";
import type { ReservedLineSnapshot } from "./reserved-line-snapshot.js";

export interface OrderStockReservedDomainEvent extends IDomainEvent {
  readonly eventType: "Inventory.OrderStockReservedDomainEvent";
  readonly customerId?: string | null;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly recipientName: string;
  readonly shippingStreet: string;
  readonly shippingCity: string;
  readonly shippingCountry: string;
  readonly shippingPostalCode: string;
  readonly reservedItems: readonly ReservedLineSnapshot[];
}
