import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

export interface ProductDiscontinuedIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "ProductDiscontinuedIntegrationEvent";
  readonly productId: string;
  readonly sku: string;
}

export function createProductDiscontinuedIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  productId: string;
  sku: string;
}): ProductDiscontinuedIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "ProductDiscontinuedIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    productId: params.productId,
    sku: params.sku,
  };
}
