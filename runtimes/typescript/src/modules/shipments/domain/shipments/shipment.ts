import { compactUuidSuffixUpper, Entity, formatDateStampUtc, newUuid, Result } from "../../../../common/domain/index.js";
import type { ShipmentDeliveredDomainEvent } from "./shipment-delivered-domain-event.js";
import type { ShipmentDispatchedDomainEvent } from "./shipment-dispatched-domain-event.js";
import { ShipmentErrors } from "./shipment-errors.js";
import type { ShipmentFulfilmentStartedDomainEvent } from "./shipment-fulfilment-started-domain-event.js";
import type { ShipmentItemInput } from "./shipment-item-input.js";
import type { ShipmentStatus } from "./shipment-status.js";

export interface ShipmentItem {
  readonly id: string;
  readonly shipmentId: string;
  readonly productId: string;
  readonly sku: string;
  readonly productName: string;
  readonly quantity: number;
}

export interface ShipmentProps {
  readonly id: string;
  readonly shipmentNumber: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly recipientName: string;
  readonly shippingStreet: string;
  readonly shippingCity: string;
  readonly shippingCountry: string;
  readonly shippingPostalCode: string;
  status: ShipmentStatus;
  carrier: string | null;
  trackingCode: string | null;
  readonly createdAtUtc: Date;
  updatedAtUtc: Date;
  dispatchedAtUtc: Date | null;
  deliveredAtUtc: Date | null;
  readonly items: ShipmentItem[];
}

export class Shipment extends Entity {
  private readonly props: ShipmentProps;

  private constructor(props: ShipmentProps) {
    super();
    this.props = props;
  }

  public get id(): string {
    return this.props.id;
  }
  public get shipmentNumber(): string {
    return this.props.shipmentNumber;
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
  public get status(): ShipmentStatus {
    return this.props.status;
  }
  public get carrier(): string | null {
    return this.props.carrier;
  }
  public get trackingCode(): string | null {
    return this.props.trackingCode;
  }
  public get createdAtUtc(): Date {
    return this.props.createdAtUtc;
  }
  public get updatedAtUtc(): Date {
    return this.props.updatedAtUtc;
  }
  public get dispatchedAtUtc(): Date | null {
    return this.props.dispatchedAtUtc;
  }
  public get deliveredAtUtc(): Date | null {
    return this.props.deliveredAtUtc;
  }
  public get items(): readonly ShipmentItem[] {
    return this.props.items;
  }

  public static create(params: {
    orderId: string;
    orderNumber: string;
    recipientName: string;
    shippingStreet: string;
    shippingCity: string;
    shippingCountry: string;
    shippingPostalCode: string;
    items: readonly ShipmentItemInput[];
    utcNow: Date;
  }): Shipment {
    const id = newUuid();
    const token = compactUuidSuffixUpper(id, 12);
    const shipmentNumber = `SHP-${formatDateStampUtc(params.utcNow)}-${token}`;

    const items: ShipmentItem[] = params.items.map((i) => ({
      id: newUuid(),
      shipmentId: id,
      productId: i.productId,
      sku: i.sku,
      productName: i.productName,
      quantity: i.quantity,
    }));

    return new Shipment({
      id,
      shipmentNumber,
      orderId: params.orderId,
      orderNumber: params.orderNumber,
      recipientName: params.recipientName,
      shippingStreet: params.shippingStreet,
      shippingCity: params.shippingCity,
      shippingCountry: params.shippingCountry,
      shippingPostalCode: params.shippingPostalCode,
      status: "Pending",
      carrier: null,
      trackingCode: null,
      createdAtUtc: params.utcNow,
      updatedAtUtc: params.utcNow,
      dispatchedAtUtc: null,
      deliveredAtUtc: null,
      items,
    });
  }

  public static rehydrate(props: ShipmentProps): Shipment {
    return new Shipment({
      ...props,
      items: [...props.items],
    });
  }

  /**
   * The first move out of `Pending` tells Orders the warehouse has started, so the order can no longer
   * be cancelled while its stock is being picked.
   */
  private raiseFulfilmentStarted(utcNow: Date): void {
    if (this.props.status !== "Pending") {
      return;
    }
    this.raise({
      id: newUuid(),
      eventType: "Shipments.ShipmentFulfilmentStartedDomainEvent",
      occurredOnUtc: utcNow,
      shipmentId: this.props.id,
      shipmentNumber: this.props.shipmentNumber,
      orderId: this.props.orderId,
    } satisfies ShipmentFulfilmentStartedDomainEvent);
  }

  public startPicking(utcNow: Date): Result<void> {
    if (this.props.status !== "Pending") {
      return Result.fail(ShipmentErrors.invalidTransition(this.props.status, "start-picking"));
    }
    this.raiseFulfilmentStarted(utcNow);
    this.props.status = "Picking";
    this.props.updatedAtUtc = utcNow;
    return Result.ok();
  }

  public markPacked(utcNow: Date): Result<void> {
    if (this.props.status !== "Pending" && this.props.status !== "Picking") {
      return Result.fail(ShipmentErrors.invalidTransition(this.props.status, "mark-packed"));
    }
    this.raiseFulfilmentStarted(utcNow);
    this.props.status = "Packed";
    this.props.updatedAtUtc = utcNow;
    return Result.ok();
  }

  public dispatch(carrier: string, trackingCode: string | null | undefined, utcNow: Date): Result<void> {
    if (
      this.props.status !== "Pending" &&
      this.props.status !== "Picking" &&
      this.props.status !== "Packed"
    ) {
      return Result.fail(ShipmentErrors.invalidTransition(this.props.status, "dispatch"));
    }

    const cleanCarrier =
      carrier && carrier.trim().length > 0 ? carrier.trim() : "DHL Express";
    const resolvedTracking =
      trackingCode && trackingCode.trim().length > 0
        ? trackingCode.trim().toUpperCase()
        : `TRK-${compactUuidSuffixUpper(this.props.id, 12)}`;

    this.raiseFulfilmentStarted(utcNow);
    this.props.status = "Dispatched";
    this.props.carrier = cleanCarrier;
    this.props.trackingCode = resolvedTracking;
    this.props.dispatchedAtUtc = utcNow;
    this.props.updatedAtUtc = utcNow;

    this.raise({
      id: newUuid(),
      eventType: "Shipments.ShipmentDispatchedDomainEvent",
      occurredOnUtc: utcNow,
      shipmentId: this.props.id,
      shipmentNumber: this.props.shipmentNumber,
      orderId: this.props.orderId,
      carrier: cleanCarrier,
      trackingCode: resolvedTracking,
    } satisfies ShipmentDispatchedDomainEvent);

    return Result.ok();
  }

  public confirmDelivery(utcNow: Date): Result<void> {
    if (this.props.status !== "Dispatched") {
      return Result.fail(ShipmentErrors.invalidTransition(this.props.status, "confirm-delivery"));
    }

    this.props.status = "Delivered";
    this.props.deliveredAtUtc = utcNow;
    this.props.updatedAtUtc = utcNow;

    this.raise({
      id: newUuid(),
      eventType: "Shipments.ShipmentDeliveredDomainEvent",
      occurredOnUtc: utcNow,
      shipmentId: this.props.id,
      shipmentNumber: this.props.shipmentNumber,
      orderId: this.props.orderId,
      deliveredAtUtc: utcNow,
    } satisfies ShipmentDeliveredDomainEvent);

    return Result.ok();
  }

  public cancelBeforeDispatch(utcNow: Date): Result<void> {
    if (this.props.status === "Cancelled") {
      return Result.ok();
    }
    if (this.props.status === "Dispatched" || this.props.status === "Delivered") {
      return Result.fail(ShipmentErrors.invalidTransition(this.props.status, "cancel"));
    }
    this.props.status = "Cancelled";
    this.props.updatedAtUtc = utcNow;
    return Result.ok();
  }
}
