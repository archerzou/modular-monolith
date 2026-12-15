import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface ProductPublishedDomainEvent extends IDomainEvent {
  readonly eventType: "Catalog.ProductPublishedDomainEvent";
  readonly productId: string;
  readonly sku: string;
  readonly name: string;
  readonly unitPrice: number;
  readonly currency: string;
}
