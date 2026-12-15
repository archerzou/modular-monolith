import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

export interface LowStockDetectedIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "LowStockDetectedIntegrationEvent";
  readonly productId: string;
  readonly sku: string;
  readonly productName: string;
  readonly availableQuantity: number;
  readonly reorderThreshold: number;
}

export function createLowStockDetectedIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  productId: string;
  sku: string;
  productName: string;
  availableQuantity: number;
  reorderThreshold: number;
}): LowStockDetectedIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "LowStockDetectedIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    productId: params.productId,
    sku: params.sku,
    productName: params.productName,
    availableQuantity: params.availableQuantity,
    reorderThreshold: params.reorderThreshold,
  };
}
