import { compactUuidSuffixUpper, Entity, formatDateStampUtc, multiplyMoney, newUuid, Result, roundMoney, sumMoney } from "../../../../common/domain/index.js";
import type { OrderCancelledDomainEvent } from "./order-cancelled-domain-event.js";
import { OrderErrors } from "./order-errors.js";
import type { OrderLineSnapshot } from "./order-line-snapshot.js";
import type { OrderPlacedDomainEvent } from "./order-placed-domain-event.js";
import type { OrderStatus } from "./order-status.js";

export interface OrderItem {
  readonly id: string;
  readonly orderId: string;
  readonly productId: string;
  readonly sku: string;
  readonly productName: string;
  readonly quantity: number;
  readonly unitPrice: number;
  readonly lineTotal: number;
}

export interface OrderProps {
  readonly id: string;
  readonly orderNumber: string;
  readonly customerId: string;
  readonly customerName: string;
  readonly customerEmail: string;
  readonly shippingStreet: string;
  readonly shippingCity: string;
  readonly shippingCountry: string;
  readonly shippingPostalCode: string;
  readonly currency: string;
  readonly totalAmount: number;
  status: OrderStatus;
  carrier: string | null;
  trackingCode: string | null;
  rejectionReason: string | null;
  cancellationReason: string | null;
  readonly idempotencyKey: string | null;
  fulfilmentStartedAtUtc: Date | null;
  readonly createdAtUtc: Date;
  updatedAtUtc: Date;
  readonly items: OrderItem[];
}

export class Order extends Entity {
  private readonly props: OrderProps;

  private constructor(props: OrderProps) {
    super();
    this.props = props;
  }

  public get id(): string {
    return this.props.id;
  }
  public get orderNumber(): string {
    return this.props.orderNumber;
  }
  public get customerId(): string {
    return this.props.customerId;
  }
  public get customerName(): string {
    return this.props.customerName;
  }
  public get customerEmail(): string {
    return this.props.customerEmail;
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
  public get currency(): string {
    return this.props.currency;
  }
  public get totalAmount(): number {
    return this.props.totalAmount;
  }
  public get status(): OrderStatus {
    return this.props.status;
  }
  public get carrier(): string | null {
    return this.props.carrier;
  }
  public get trackingCode(): string | null {
    return this.props.trackingCode;
  }
  public get rejectionReason(): string | null {
    return this.props.rejectionReason;
  }
  public get cancellationReason(): string | null {
    return this.props.cancellationReason;
  }
  public get idempotencyKey(): string | null {
    return this.props.idempotencyKey;
  }

  public get fulfilmentStartedAtUtc(): Date | null {
    return this.props.fulfilmentStartedAtUtc;
  }

  public get createdAtUtc(): Date {
    return this.props.createdAtUtc;
  }
  public get updatedAtUtc(): Date {
    return this.props.updatedAtUtc;
  }
  public get items(): readonly OrderItem[] {
    return this.props.items;
  }

  public static create(params: {
    customerId: string;
    customerName: string;
    recipientName?: string | null;
    customerEmail: string;
    shippingStreet: string;
    shippingCity: string;
    shippingCountry: string;
    shippingPostalCode: string;
    currency: string;
    lineSnapshots: readonly OrderLineSnapshot[];
    idempotencyKey?: string | null;
    utcNow: Date;
  }): Result<Order> {
    if (params.lineSnapshots.length === 0) {
      return Result.fail<Order>(OrderErrors.emptyOrder);
    }

    const orderId = newUuid();
    const shortToken = compactUuidSuffixUpper(orderId, 12);
    const orderNumber = `ORD-${formatDateStampUtc(params.utcNow)}-${shortToken}`;

    const items: OrderItem[] = [];
    for (const line of params.lineSnapshots) {
      const lineTotal = multiplyMoney(roundMoney(line.unitPrice), line.quantity);
      items.push({
        id: newUuid(),
        orderId,
        productId: line.productId,
        sku: line.sku,
        productName: line.productName,
        quantity: line.quantity,
        unitPrice: roundMoney(line.unitPrice),
        lineTotal,
      });
    }

    const cleanCustomerName = params.customerName.trim();
    const effectiveRecipient =
      params.recipientName && params.recipientName.trim().length > 0
        ? params.recipientName.trim()
        : cleanCustomerName;

    const order = new Order({
      id: orderId,
      orderNumber,
      customerId: params.customerId,
      customerName: cleanCustomerName,
      customerEmail: params.customerEmail.trim().toLowerCase(),
      shippingStreet: params.shippingStreet.trim(),
      shippingCity: params.shippingCity.trim(),
      shippingCountry: params.shippingCountry.trim(),
      shippingPostalCode: params.shippingPostalCode.trim(),
      currency: params.currency.trim().toUpperCase(),
      totalAmount: sumMoney(items.map((item) => item.lineTotal)),
      status: "PendingStock",
      carrier: null,
      trackingCode: null,
      rejectionReason: null,
      cancellationReason: null,
      idempotencyKey: params.idempotencyKey?.trim() || null,
      fulfilmentStartedAtUtc: null,
      createdAtUtc: params.utcNow,
      updatedAtUtc: params.utcNow,
      items,
    });

    order.raise({
      id: newUuid(),
      eventType: "Orders.OrderPlacedDomainEvent",
      occurredOnUtc: params.utcNow,
      orderId: order.id,
      orderNumber: order.orderNumber,
      customerId: order.customerId,
      customerName: effectiveRecipient,
      customerEmail: order.customerEmail,
      shippingStreet: order.shippingStreet,
      shippingCity: order.shippingCity,
      shippingCountry: order.shippingCountry,
      shippingPostalCode: order.shippingPostalCode,
      items: params.lineSnapshots,
    } satisfies OrderPlacedDomainEvent);

    return Result.ok(order);
  }

  public static rehydrate(props: OrderProps): Order {
    return new Order({
      ...props,
      items: [...props.items],
    });
  }

  public confirmStock(utcNow: Date): void {
    if (this.props.status !== "PendingStock") {
      return;
    }
    this.props.status = "Confirmed";
    this.props.updatedAtUtc = utcNow;
  }

  public rejectNoStock(reason: string, utcNow: Date): void {
    if (this.props.status !== "PendingStock") {
      return;
    }
    this.props.status = "StockRejected";
    this.props.rejectionReason = reason;
    this.props.updatedAtUtc = utcNow;
  }

  public cancel(reason: string, utcNow: Date): Result<void> {
    if (this.props.status !== "PendingStock" && this.props.status !== "Confirmed") {
      return Result.fail(OrderErrors.cannotCancelInStatus(this.props.status));
    }
    if (this.props.fulfilmentStartedAtUtc !== null) {
      return Result.fail(OrderErrors.fulfilmentStarted);
    }

    const cleanReason =
      reason && reason.trim().length > 0 ? reason.trim() : "Customer requested cancellation";
    this.props.status = "Cancelled";
    this.props.cancellationReason = cleanReason;
    this.props.updatedAtUtc = utcNow;

    this.raise({
      id: newUuid(),
      eventType: "Orders.OrderCancelledDomainEvent",
      occurredOnUtc: utcNow,
      orderId: this.props.id,
      orderNumber: this.props.orderNumber,
      reason: cleanReason,
    } satisfies OrderCancelledDomainEvent);

    return Result.ok();
  }

  /** Records that the warehouse started picking, after which the order can no longer be cancelled. */
  public markFulfilmentStarted(utcNow: Date): void {
    if (this.props.fulfilmentStartedAtUtc !== null) {
      return;
    }
    // PendingStock is accepted: a shipment exists only after stock was reserved, so the stock event is just late.
    if (this.props.status !== "PendingStock" && this.props.status !== "Confirmed") {
      return;
    }
    this.props.fulfilmentStartedAtUtc = utcNow;
    this.props.updatedAtUtc = utcNow;
  }

  public markShipped(carrier: string, trackingCode: string, utcNow: Date): void {
    if (this.props.status === "Cancelled" || this.props.status === "StockRejected") {
      return;
    }
    if (this.props.status === "Delivered") {
      // Delivered was handled before dispatched: keep the status, take the carrier and tracking code once.
      if (this.props.carrier !== null) {
        return;
      }
    } else {
      this.props.status = "Shipped";
    }
    this.props.carrier = carrier;
    this.props.trackingCode = trackingCode;
    this.props.updatedAtUtc = utcNow;
  }

  public markDelivered(utcNow: Date): void {
    // PendingStock and Confirmed are accepted: the stock or dispatched event of a delivered shipment is just late.
    if (
      this.props.status !== "PendingStock" &&
      this.props.status !== "Confirmed" &&
      this.props.status !== "Shipped"
    ) {
      return;
    }
    this.props.status = "Delivered";
    this.props.updatedAtUtc = utcNow;
  }
}
