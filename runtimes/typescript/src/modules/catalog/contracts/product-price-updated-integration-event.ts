import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

export interface ProductPriceUpdatedIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "ProductPriceUpdatedIntegrationEvent";
  readonly productId: string;
  readonly sku: string;
  readonly previousUnitPrice: number;
  readonly newUnitPrice: number;
  readonly currency: string;
}

export function createProductPriceUpdatedIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  productId: string;
  sku: string;
  previousUnitPrice: number;
  newUnitPrice: number;
  currency: string;
}): ProductPriceUpdatedIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "ProductPriceUpdatedIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    productId: params.productId,
    sku: params.sku,
    previousUnitPrice: params.previousUnitPrice,
    newUnitPrice: params.newUnitPrice,
    currency: params.currency,
  };
}
