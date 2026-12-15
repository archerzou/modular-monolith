import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface LowStockDetectedDomainEvent extends IDomainEvent {
  readonly eventType: "Inventory.LowStockDetectedDomainEvent";
  readonly productId: string;
  readonly sku: string;
  readonly productName: string;
  readonly availableQuantity: number;
  readonly reorderThreshold: number;
}
