import { Entity, newUuid } from "../../../../common/domain/index.js";
import type { OrderStockRejectedDomainEvent } from "./order-stock-rejected-domain-event.js";
import type { OrderStockReservedDomainEvent } from "./order-stock-reserved-domain-event.js";
import type { ReservationStatus } from "./reservation-status.js";
import type { ReservedLineSnapshot } from "./reserved-line-snapshot.js";

export interface StockReservationLine {
  readonly id: string;
  readonly stockReservationId: string;
  readonly productId: string;
  readonly sku: string;
  readonly productName: string;
  readonly quantity: number;
}

export interface StockReservationProps {
  readonly id: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly recipientName: string;
  readonly shippingStreet: string;
  readonly shippingCity: string;
  readonly shippingCountry: string;
  readonly shippingPostalCode: string;
  status: ReservationStatus;
  readonly rejectionReason: string | null;
  readonly createdAtUtc: Date;
  updatedAtUtc: Date;
  readonly lines: StockReservationLine[];
}

export class StockReservation extends Entity {
  private readonly props: StockReservationProps;

  private constructor(props: StockReservationProps) {
    super();
    this.props = props;
  }

  public get id(): string {
    return this.props.id;
  }
  public get orderId(): string {
    return this.props.orderId;
  }
  public get orderNumber(): string {
    return this.props.orderNumber;
  }
  public get recipientName(): string {
    return this.props.recipientName;
  }
  public get shippingStreet(): string {
    return this.props.shippingStreet;
  }
  public get shippingCity(): string {
    return this.props.shippingCity;
  }
  public get shippingCountry(): string {
    return this.props.shippingCountry;
  }
  public get shippingPostalCode(): string {
    return this.props.shippingPostalCode;
  }
  public get status(): ReservationStatus {
    return this.props.status;
  }
  public get rejectionReason(): string | null {
    return this.props.rejectionReason;
  }
  public get createdAtUtc(): Date {
    return this.props.createdAtUtc;
  }
  public get updatedAtUtc(): Date {
    return this.props.updatedAtUtc;
  }
  public get lines(): readonly StockReservationLine[] {
    return this.props.lines;
  }

  public static createReserved(params: {
    customerId?: string | null;
    orderId: string;
    orderNumber: string;
    recipientName: string;
    shippingStreet: string;
    shippingCity: string;
    shippingCountry: string;
    shippingPostalCode: string;
    items: readonly ReservedLineSnapshot[];
    utcNow: Date;
  }): StockReservation {
    const reservationId = newUuid();
    const lines: StockReservationLine[] = params.items.map((item) => ({
      id: newUuid(),
      stockReservationId: reservationId,
      productId: item.productId,
      sku: item.sku,
      productName: item.productName,
      quantity: item.quantity,
    }));

    const reservation = new StockReservation({
      id: reservationId,
      orderId: params.orderId,
      orderNumber: params.orderNumber,
      recipientName: params.recipientName,
      shippingStreet: params.shippingStreet,
      shippingCity: params.shippingCity,
      shippingCountry: params.shippingCountry,
      shippingPostalCode: params.shippingPostalCode,
      status: "Reserved",
      rejectionReason: null,
      createdAtUtc: params.utcNow,
      updatedAtUtc: params.utcNow,
      lines,
    });

    reservation.raise({
      id: newUuid(),
      eventType: "Inventory.OrderStockReservedDomainEvent",
      customerId: params.customerId ?? null,
      occurredOnUtc: params.utcNow,
      orderId: params.orderId,
      orderNumber: params.orderNumber,
      recipientName: params.recipientName,
      shippingStreet: params.shippingStreet,
      shippingCity: params.shippingCity,
      shippingCountry: params.shippingCountry,
      shippingPostalCode: params.shippingPostalCode,
      reservedItems: params.items,
    } satisfies OrderStockReservedDomainEvent);

    return reservation;
  }

  public static createRejected(params: {
    orderId: string;
    orderNumber: string;
    recipientName: string;
    shippingStreet?: string;
    shippingCity?: string;
    shippingCountry?: string;
    shippingPostalCode?: string;
    reason: string;
    utcNow: Date;
  }): StockReservation {
    const reservation = new StockReservation({
      id: newUuid(),
      orderId: params.orderId,
      orderNumber: params.orderNumber,
      recipientName: params.recipientName,
      shippingStreet: params.shippingStreet ?? "",
      shippingCity: params.shippingCity ?? "",
      shippingCountry: params.shippingCountry ?? "",
      shippingPostalCode: params.shippingPostalCode ?? "",
      status: "Rejected",
      rejectionReason: params.reason,
      createdAtUtc: params.utcNow,
      updatedAtUtc: params.utcNow,
      lines: [],
    });

    reservation.raise({
      id: newUuid(),
      eventType: "Inventory.OrderStockRejectedDomainEvent",
      occurredOnUtc: params.utcNow,
      orderId: params.orderId,
      orderNumber: params.orderNumber,
      reason: params.reason,
    } satisfies OrderStockRejectedDomainEvent);

    return reservation;
  }

  public static rehydrate(props: StockReservationProps): StockReservation {
    return new StockReservation({
      ...props,
      lines: [...props.lines],
    });
  }

  public markReleased(utcNow: Date): boolean {
    if (this.props.status !== "Reserved") {
      return false;
    }
    this.props.status = "Released";
    this.props.updatedAtUtc = utcNow;
    return true;
  }

  /**
   * Commits a reserved order on dispatch. A released one is committed too: the warehouse started before
   * the cancellation landed, so the goods left even though the hold was given back.
   */
  public markCommitted(utcNow: Date): boolean {
    if (this.props.status !== "Reserved" && this.props.status !== "Released") {
      return false;
    }
    this.props.status = "Committed";
    this.props.updatedAtUtc = utcNow;
    return true;
  }
}
