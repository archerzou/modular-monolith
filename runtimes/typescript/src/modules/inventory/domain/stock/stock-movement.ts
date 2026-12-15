import { Entity, newUuid } from "../../../../common/domain/index.js";
import type { StockMovementType } from "./stock-movement-type.js";

export interface StockMovementProps {
  readonly id: string;
  readonly stockItemId: string;
  readonly productId: string;
  readonly sku: string;
  readonly movementType: StockMovementType;
  readonly quantityDelta: number;
  readonly reference: string;
  readonly occurredAtUtc: Date;
}

export class StockMovement extends Entity {
  private readonly props: StockMovementProps;

  private constructor(props: StockMovementProps) {
    super();
    this.props = props;
  }

  public get id(): string {
    return this.props.id;
  }
  public get stockItemId(): string {
    return this.props.stockItemId;
  }
  public get productId(): string {
    return this.props.productId;
  }
  public get sku(): string {
    return this.props.sku;
  }
  public get movementType(): StockMovementType {
    return this.props.movementType;
  }
  public get quantityDelta(): number {
    return this.props.quantityDelta;
  }
  public get reference(): string {
    return this.props.reference;
  }
  public get occurredAtUtc(): Date {
    return this.props.occurredAtUtc;
  }

  public static create(params: Omit<StockMovementProps, "id">): StockMovement {
    return new StockMovement({
      id: newUuid(),
      ...params,
    });
  }
}
