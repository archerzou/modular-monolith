import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

export interface ProductPublishedIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "ProductPublishedIntegrationEvent";
  readonly productId: string;
  readonly sku: string;
  readonly name: string;
  readonly unitPrice: number;
  readonly currency: string;
}

export function createProductPublishedIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  productId: string;
  sku: string;
  name: string;
  unitPrice: number;
  currency: string;
}): ProductPublishedIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "ProductPublishedIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    productId: params.productId,
    sku: params.sku,
    name: params.name,
    unitPrice: params.unitPrice,
    currency: params.currency,
  };
}
