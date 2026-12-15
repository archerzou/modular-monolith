import { Entity, newUuid, Result } from "../../../../common/domain/index.js";
import { InventoryErrors } from "./inventory-errors.js";
import type { LowStockDetectedDomainEvent } from "./low-stock-detected-domain-event.js";
import { StockMovement } from "./stock-movement.js";

export interface StockItemProps {
  readonly id: string;
  readonly productId: string;
  readonly sku: string;
  readonly productName: string;
  quantityOnHand: number;
  quantityReserved: number;
  reorderThreshold: number;
  isDiscontinued: boolean;
  updatedAtUtc: Date;
  readonly rowXmin?: string | null;
}

export class StockItem extends Entity {
  private readonly props: StockItemProps;

  private constructor(props: StockItemProps) {
    super();
    this.props = props;
  }

  public get id(): string {
    return this.props.id;
  }
  public get productId(): string {
    return this.props.productId;
  }
  public get sku(): string {
    return this.props.sku;
  }
  public get productName(): string {
    return this.props.productName;
  }
  public get quantityOnHand(): number {
    return this.props.quantityOnHand;
  }
  public get quantityReserved(): number {
    return this.props.quantityReserved;
  }
  public get availableQuantity(): number {
    return this.props.quantityOnHand - this.props.quantityReserved;
  }
  public get reorderThreshold(): number {
    return this.props.reorderThreshold;
  }
  public get isDiscontinued(): boolean {
    return this.props.isDiscontinued;
  }
  public get updatedAtUtc(): Date {
    return this.props.updatedAtUtc;
  }
  public get rowXmin(): string | null {
    return this.props.rowXmin ?? null;
  }

  public static provision(params: {
    productId: string;
    sku: string;
    productName: string;
    initialQuantity: number;
    reorderThreshold: number;
    utcNow: Date;
  }): { item: StockItem; initialMovement: StockMovement | null } {
    const safeInitial = Math.max(0, Math.trunc(params.initialQuantity));
    const item = new StockItem({
      id: newUuid(),
      productId: params.productId,
      sku: params.sku.trim().toUpperCase(),
      productName: params.productName.trim(),
      quantityOnHand: safeInitial,
      quantityReserved: 0,
      reorderThreshold: Math.max(0, Math.trunc(params.reorderThreshold)),
      isDiscontinued: false,
      updatedAtUtc: params.utcNow,
    });

    const initialMovement =
      safeInitial > 0
        ? StockMovement.create({
            stockItemId: item.id,
            productId: item.productId,
            sku: item.sku,
            movementType: "InitialStock",
            quantityDelta: safeInitial,
            reference: "Opening stock",
            occurredAtUtc: params.utcNow,
          })
        : null;

    return { item, initialMovement };
  }

  public static rehydrate(props: StockItemProps): StockItem {
    return new StockItem({ ...props });
  }

  public restock(quantity: number, reference: string, utcNow: Date): Result<StockMovement> {
    if (this.props.isDiscontinued) {
      return Result.fail<StockMovement>(InventoryErrors.discontinuedRestockForbidden);
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return Result.fail<StockMovement>(InventoryErrors.invalidQuantity);
    }

    this.props.quantityOnHand += quantity;
    this.props.updatedAtUtc = utcNow;

    return Result.ok(
      StockMovement.create({
        stockItemId: this.props.id,
        productId: this.props.productId,
        sku: this.props.sku,
        movementType: "Restock",
        quantityDelta: quantity,
        reference:
          reference && reference.trim().length > 0 ? reference.trim() : "Manual warehouse restock",
        occurredAtUtc: utcNow,
      }),
    );
  }

  public adjust(
    quantityDelta: number,
    newReorderThreshold: number | null | undefined,
    reason: string,
    utcNow: Date,
  ): Result<StockMovement> {
    const projectedOnHand = this.props.quantityOnHand + Math.trunc(quantityDelta);
    if (projectedOnHand < this.props.quantityReserved) {
      return Result.fail<StockMovement>(InventoryErrors.negativeOnHandResult);
    }

    this.props.quantityOnHand = projectedOnHand;
    if (typeof newReorderThreshold === "number" && Number.isFinite(newReorderThreshold)) {
      this.props.reorderThreshold = Math.max(0, Math.trunc(newReorderThreshold));
    }

    this.props.updatedAtUtc = utcNow;
    this.checkLowStockThreshold(utcNow);

    return Result.ok(
      StockMovement.create({
        stockItemId: this.props.id,
        productId: this.props.productId,
        sku: this.props.sku,
        movementType: "Adjustment",
        quantityDelta: Math.trunc(quantityDelta),
        reference:
          reason && reason.trim().length > 0 ? reason.trim() : "Inventory cycle count adjustment",
        occurredAtUtc: utcNow,
      }),
    );
  }

  public reserve(quantity: number, orderNumber: string, utcNow: Date): Result<StockMovement> {
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return Result.fail<StockMovement>(InventoryErrors.invalidQuantity);
    }
    if (this.availableQuantity < quantity) {
      return Result.fail<StockMovement>(
        InventoryErrors.insufficientStock(this.props.sku, quantity, this.availableQuantity),
      );
    }

    this.props.quantityReserved += quantity;
    this.props.updatedAtUtc = utcNow;
    this.checkLowStockThreshold(utcNow);

    return Result.ok(
      StockMovement.create({
        stockItemId: this.props.id,
        productId: this.props.productId,
        sku: this.props.sku,
        movementType: "Reserved",
        quantityDelta: -quantity,
        reference: `Reserved for order ${orderNumber}`,
        occurredAtUtc: utcNow,
      }),
    );
  }

  public releaseReservation(quantity: number, orderNumber: string, utcNow: Date): StockMovement {
    const released = Math.min(this.props.quantityReserved, Math.max(0, Math.trunc(quantity)));
    this.props.quantityReserved -= released;
    this.props.updatedAtUtc = utcNow;

    return StockMovement.create({
      stockItemId: this.props.id,
      productId: this.props.productId,
      sku: this.props.sku,
      movementType: "Released",
      quantityDelta: released,
      reference: `Released from cancelled order ${orderNumber}`,
      occurredAtUtc: utcNow,
    });
  }

  public commitDispatch(quantity: number, shipmentNumber: string, utcNow: Date): StockMovement {
    const committed = Math.min(this.props.quantityReserved, Math.max(0, Math.trunc(quantity)));
    this.props.quantityReserved -= committed;
    this.props.quantityOnHand = Math.max(0, this.props.quantityOnHand - committed);
    this.props.updatedAtUtc = utcNow;

    return StockMovement.create({
      stockItemId: this.props.id,
      productId: this.props.productId,
      sku: this.props.sku,
      movementType: "Dispatched",
      quantityDelta: -committed,
      reference: `Dispatched in shipment ${shipmentNumber}`,
      occurredAtUtc: utcNow,
    });
  }

  /**
   * Takes shipped units off the shelf when their reservation was already released, without touching what
   * other orders hold reserved.
   */
  public dispatchReleased(quantity: number, shipmentNumber: string, utcNow: Date): StockMovement {
    const dispatched = Math.max(0, Math.min(Math.trunc(quantity), this.props.quantityOnHand));
    this.props.quantityOnHand -= dispatched;
    this.props.updatedAtUtc = utcNow;

    return StockMovement.create({
      stockItemId: this.props.id,
      productId: this.props.productId,
      sku: this.props.sku,
      movementType: "Dispatched",
      quantityDelta: -dispatched,
      reference: `Dispatched in shipment ${shipmentNumber} after its order was cancelled`,
      occurredAtUtc: utcNow,
    });
  }

  public markDiscontinued(utcNow: Date): void {
    this.props.isDiscontinued = true;
    this.props.updatedAtUtc = utcNow;
  }

  private checkLowStockThreshold(utcNow: Date): void {
    if (this.availableQuantity <= this.props.reorderThreshold && !this.props.isDiscontinued) {
      this.raise({
        id: newUuid(),
        eventType: "Inventory.LowStockDetectedDomainEvent",
        occurredOnUtc: utcNow,
        productId: this.props.productId,
        sku: this.props.sku,
        productName: this.props.productName,
        availableQuantity: this.availableQuantity,
        reorderThreshold: this.props.reorderThreshold,
      } satisfies LowStockDetectedDomainEvent);
    }
  }
}
