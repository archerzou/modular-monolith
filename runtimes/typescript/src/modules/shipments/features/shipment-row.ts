import { toIsoUtc } from "../../../common/timestamps.js";
export interface ShipmentItemResponse {
  readonly id: string;
  readonly productId: string;
  readonly sku: string;
  readonly productName: string;
  readonly quantity: number;
}

export interface ShipmentResponse {
  readonly id: string;
  readonly shipmentNumber: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly recipientName: string;
  readonly shippingStreet: string;
  readonly shippingCity: string;
  readonly shippingCountry: string;
  readonly shippingPostalCode: string;
  readonly status: string;
  readonly carrier: string | null;
  readonly trackingCode: string | null;
  readonly createdAtUtc: string;
  readonly dispatchedAtUtc: string | null;
  readonly deliveredAtUtc: string | null;
  readonly items: readonly ShipmentItemResponse[];
}


export interface ShipmentHeadSqlRow extends Record<string, unknown> {
  id: string;
  shipment_number: string;
  order_id: string;
  order_number: string;
  recipient_name: string;
  shipping_street: string;
  shipping_city: string;
  shipping_country: string;
  shipping_postal_code: string;
  status: string;
  carrier: string | null;
  tracking_code: string | null;
  created_at_utc: Date | string;
  dispatched_at_utc: Date | string | null;
  delivered_at_utc: Date | string | null;
}

export interface ShipmentItemSqlRow extends Record<string, unknown> {
  shipment_id: string;
  id: string;
  product_id: string;
  sku: string;
  product_name: string;
  quantity: number | string;
}

export function mapShipmentHead(
  row: ShipmentHeadSqlRow,
  items: readonly ShipmentItemResponse[],
): ShipmentResponse {
  return {
    id: row.id,
    shipmentNumber: row.shipment_number,
    orderId: row.order_id,
    orderNumber: row.order_number,
    recipientName: row.recipient_name,
    shippingStreet: row.shipping_street,
    shippingCity: row.shipping_city,
    shippingCountry: row.shipping_country,
    shippingPostalCode: row.shipping_postal_code,
    status: row.status,
    carrier: row.carrier ?? null,
    trackingCode: row.tracking_code ?? null,
    createdAtUtc: toIsoUtc(row.created_at_utc),
    dispatchedAtUtc: row.dispatched_at_utc ? toIsoUtc(row.dispatched_at_utc) : null,
    deliveredAtUtc: row.delivered_at_utc ? toIsoUtc(row.delivered_at_utc) : null,
    items,
  };
}
