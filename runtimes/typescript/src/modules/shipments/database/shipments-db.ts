import { type OutboxWakeupSignal, insertOutboxMessages } from "../../../common/outbox/outbox.js";
import { type PgPool, type SchemaTransactionContext, runInSchemaTransaction } from "../../../common/database.js";
import { Result } from "../../../common/domain/index.js";
import { Shipment, type ShipmentItem, ShipmentErrors, type ShipmentStatus } from "../domain/index.js";
import { SHIPMENTS_SCHEMA } from "./schema.js";



/** The shipments module database: runs a unit of work inside one `shipments` schema transaction. */
export class ShipmentsDb {
  public constructor(
    private readonly pool: PgPool,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  public async runInTransaction<T>(work: (tx: ShipmentsTransaction) => Promise<T>): Promise<T> {
    return runInSchemaTransaction(this.pool, SHIPMENTS_SCHEMA, (tx) => work(new ShipmentsTransaction(tx, this.wakeupSignal)));
  }

  /**
   * Applies a warehouse transition with a compare-and-set on the status it read: the shipment is read without a
   * lock, and the write only lands if no other request moved it in the meantime. The request that loses the race
   * gets Shipments.ChangedConcurrently (409) instead of overwriting the winner and raising its events a second
   * time, and a transition the domain refuses never opens a transaction.
   */
  public async changeShipment(id: string, change: (shipment: Shipment) => Result<void>): Promise<Result<void>> {
    const shipment = await findShipment(this.pool, "WHERE id = $1::uuid", [id]);
    if (!shipment) {
      return Result.fail(ShipmentErrors.notFound(id));
    }
    const readStatus = shipment.status;
    const changed = change(shipment);
    if (changed.isFailure) {
      return changed;
    }
    return this.runInTransaction(async (tx) => {
      if (!(await tx.updateShipment(shipment, readStatus))) {
        return Result.fail(ShipmentErrors.changedConcurrently(id));
      }
      return Result.ok();
    });
  }
}

type ShipmentHeadDbRow = {
  id: string;
  shipment_number: string;
  order_id: string;
  order_number: string;
  recipient_name: string;
  shipping_street: string;
  shipping_city: string;
  shipping_country: string;
  shipping_postal_code: string;
  status: ShipmentStatus;
  carrier: string | null;
  tracking_code: string | null;
  created_at_utc: Date | string;
  updated_at_utc: Date | string;
  dispatched_at_utc: Date | string | null;
  delivered_at_utc: Date | string | null;
};

type ShipmentItemDbRow = {
  id: string;
  shipment_id: string;
  product_id: string;
  sku: string;
  product_name: string;
  quantity: number | string;
};

/** Anything that runs a query: the pool for an unlocked read, a transaction's client for a locked one. */
type QueryRunner = Pick<PgPool, "query">;

async function findShipment(db: QueryRunner, whereClause: string, params: readonly unknown[]): Promise<Shipment | null> {
  const headRes = await db.query<ShipmentHeadDbRow>(
    `SELECT id, shipment_number, order_id, order_number, recipient_name,
            shipping_street, shipping_city, shipping_country, shipping_postal_code,
            status, carrier, tracking_code, created_at_utc, updated_at_utc,
            dispatched_at_utc, delivered_at_utc
     FROM shipments.shipments
     ${whereClause}`,
    [...params],
  );

  const head = headRes.rows[0];
  if (!head) {
    return null;
  }

  const itemRes = await db.query<ShipmentItemDbRow>(
    `SELECT id, shipment_id, product_id, sku, product_name, quantity
     FROM shipments.shipment_items
     WHERE shipment_id = $1::uuid
     ORDER BY sku ASC`,
    [head.id],
  );

  const items: ShipmentItem[] = itemRes.rows.map((r) => ({
    id: r.id,
    shipmentId: r.shipment_id,
    productId: r.product_id,
    sku: r.sku,
    productName: r.product_name,
    quantity: Number(r.quantity),
  }));

  return Shipment.rehydrate({
    id: head.id,
    shipmentNumber: head.shipment_number,
    orderId: head.order_id,
    orderNumber: head.order_number,
    recipientName: head.recipient_name,
    shippingStreet: head.shipping_street,
    shippingCity: head.shipping_city,
    shippingCountry: head.shipping_country,
    shippingPostalCode: head.shipping_postal_code,
    status: head.status,
    carrier: head.carrier,
    trackingCode: head.tracking_code,
    createdAtUtc: new Date(head.created_at_utc),
    updatedAtUtc: new Date(head.updated_at_utc),
    dispatchedAtUtc: head.dispatched_at_utc ? new Date(head.dispatched_at_utc) : null,
    deliveredAtUtc: head.delivered_at_utc ? new Date(head.delivered_at_utc) : null,
    items,
  });
}

/** Reads and writes for one open `shipments` schema transaction. */
export class ShipmentsTransaction {
  private readonly schemaName = SHIPMENTS_SCHEMA;

  public constructor(
    private readonly tx: SchemaTransactionContext,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  public async lockOrder(orderId: string): Promise<void> {
    await this.tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))", [orderId]);
  }

  public async isOrderCancelled(orderId: string): Promise<boolean> {
    const result = await this.tx.client.query("SELECT 1 FROM shipments.cancelled_orders WHERE order_id = $1", [orderId]);
    return result.rows.length > 0;
  }

  public async recordCancellation(orderId: string): Promise<void> {
    await this.tx.client.query("INSERT INTO shipments.cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING", [orderId]);
  }

  public async getShipmentByOrderId(orderId: string): Promise<Shipment | null> {
    return findShipment(this.tx.client, "WHERE order_id = $1::uuid FOR UPDATE", [orderId]);
  }

  public async insertShipment(shipment: Shipment, customerId: string | null = null): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO shipments.shipments (
         id, shipment_number, order_id, order_number, recipient_name,
         shipping_street, shipping_city, shipping_country, shipping_postal_code,
         status, carrier, tracking_code, created_at_utc, updated_at_utc,
         dispatched_at_utc, delivered_at_utc, customer_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,  $15, $16, $17)`,
      [
        shipment.id,
        shipment.shipmentNumber,
        shipment.orderId,
        shipment.orderNumber,
        shipment.recipientName,
        shipment.shippingStreet,
        shipment.shippingCity,
        shipment.shippingCountry,
        shipment.shippingPostalCode,
        shipment.status,
        shipment.carrier,
        shipment.trackingCode,
        shipment.createdAtUtc,
        shipment.updatedAtUtc,
        shipment.dispatchedAtUtc,
        shipment.deliveredAtUtc,
        customerId,
      ],
    );

    // All lines in one statement: one round trip whatever the size of the shipment.
    const items = shipment.items;
    await this.tx.client.query(
      `INSERT INTO shipments.shipment_items (id, shipment_id, product_id, sku, product_name, quantity)
       SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::uuid[]),
              unnest($4::varchar[]), unnest($5::varchar[]), unnest($6::int[])`,
      [
        items.map((i) => i.id),
        items.map((i) => i.shipmentId),
        items.map((i) => i.productId),
        items.map((i) => i.sku),
        items.map((i) => i.productName),
        items.map((i) => i.quantity),
      ],
    );

    await insertOutboxMessages(this.tx, this.schemaName, [shipment], this.wakeupSignal);
  }

  /**
   * Writes the shipment and its events. With `expectedStatus` the write is a compare-and-set that lands only while
   * the stored status is still that one; returns false when it did not land (and nothing was written).
   */
  public async updateShipment(shipment: Shipment, expectedStatus?: ShipmentStatus): Promise<boolean> {
    const res = await this.tx.client.query(
      `UPDATE shipments.shipments
       SET status = $2,
           carrier = $3,
           tracking_code = $4,
           updated_at_utc = $5,
           dispatched_at_utc = $6,
           delivered_at_utc = $7
       WHERE id = $1::uuid AND ($8::varchar IS NULL OR status = $8::varchar)`,
      [
        shipment.id,
        shipment.status,
        shipment.carrier,
        shipment.trackingCode,
        shipment.updatedAtUtc,
        shipment.dispatchedAtUtc,
        shipment.deliveredAtUtc,
        expectedStatus ?? null,
      ],
    );
    if (res.rowCount === 0) {
      return false;
    }

    await insertOutboxMessages(this.tx, this.schemaName, [shipment], this.wakeupSignal);
    return true;
  }
}
