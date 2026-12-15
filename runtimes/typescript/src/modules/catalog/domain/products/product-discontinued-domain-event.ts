import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface ProductDiscontinuedDomainEvent extends IDomainEvent {
  readonly eventType: "Catalog.ProductDiscontinuedDomainEvent";
  readonly productId: string;
  readonly sku: string;
}
