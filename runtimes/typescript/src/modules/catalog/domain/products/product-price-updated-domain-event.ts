import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface ProductPriceUpdatedDomainEvent extends IDomainEvent {
  readonly eventType: "Catalog.ProductPriceUpdatedDomainEvent";
  readonly productId: string;
  readonly sku: string;
  readonly previousUnitPrice: number;
  readonly newUnitPrice: number;
  readonly currency: string;
}
