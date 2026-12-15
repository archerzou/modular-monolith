import { isUniqueViolation, type PgPool, type SchemaTransactionContext, runInSchemaTransaction } from "../../../common/database.js";
import { Customer, Order, type OrderItem, type OrderStatus } from "../domain/index.js";
import { type OutboxWakeupSignal, insertOutboxMessages } from "../../../common/outbox/outbox.js";
import { ORDERS_SCHEMA } from "./schema.js";



const IDEMPOTENCY_KEY_INDEX = "ix_orders_customer_id_idempotency_key";

/** True when `error` is the unique violation of (customer_id, idempotency_key). */
export function isIdempotencyKeyConflict(error: unknown): boolean {
  return isUniqueViolation(error, IDEMPOTENCY_KEY_INDEX);
}

/** The orders module database: runs a unit of work inside one `orders` schema transaction. */
export class OrdersDb {
  public constructor(
    private readonly pool: PgPool,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  public async runInTransaction<T>(work: (tx: OrdersTransaction) => Promise<T>): Promise<T> {
    return runInSchemaTransaction(this.pool, ORDERS_SCHEMA, (tx) => work(new OrdersTransaction(tx, this.wakeupSignal)));
  }

  /** The order this customer already placed with `key`, if any. One read, so it runs without a transaction. */
  public async findOrderIdByIdempotencyKey(customerId: string, key: string): Promise<string | null> {
    const res = await this.pool.query<{ id: string }>(
      "SELECT id FROM orders.orders WHERE customer_id = $1::uuid AND idempotency_key = $2",
      [customerId, key],
    );
    return res.rows[0]?.id ?? null;
  }
}

/** Reads and writes for one open `orders` schema transaction. */
export class OrdersTransaction {
  private readonly schemaName = ORDERS_SCHEMA;

  public constructor(
    private readonly tx: SchemaTransactionContext,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  public async getCustomer(id: string): Promise<Customer | null> {
    const res = await this.tx.client.query<{
      id: string;
      email: string;
      first_name: string;
      last_name: string;
      created_at_utc: Date | string;
    }>(
      `SELECT id, email, first_name, last_name, created_at_utc
       FROM orders.customers
       WHERE id = $1::uuid`,
      [id],
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    return Customer.rehydrate({
      id: row.id,
      email: row.email,
      firstName: row.first_name,
      lastName: row.last_name,
      createdAtUtc: new Date(row.created_at_utc),
    });
  }

  public async insertCustomer(customer: Customer): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO orders.customers (id, email, first_name, last_name, created_at_utc)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO NOTHING`,
      [customer.id, customer.email, customer.firstName, customer.lastName, customer.createdAtUtc],
    );
  }

  /**
   * Writes the profile a Users event carries unless the row already holds a newer one, so the events of one
   * user can be handled in any order. A row without a profile timestamp is the order placement fallback.
   */
  public async upsertCustomerProfile(customer: Customer, profileUpdatedAtUtc: Date): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO orders.customers AS c (id, email, first_name, last_name, created_at_utc, profile_updated_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE
       SET email = EXCLUDED.email, first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name,
           profile_updated_at_utc = EXCLUDED.profile_updated_at_utc
       WHERE c.profile_updated_at_utc IS NULL OR c.profile_updated_at_utc <= EXCLUDED.profile_updated_at_utc`,
      [customer.id, customer.email, customer.firstName, customer.lastName, customer.createdAtUtc, profileUpdatedAtUtc],
    );
  }

  public async getOrder(id: string): Promise<Order | null> {
    const headRes = await this.tx.client.query<{
      id: string;
      order_number: string;
      customer_id: string;
      customer_name: string;
      customer_email: string;
      shipping_street: string;
      shipping_city: string;
      shipping_country: string;
      shipping_postal_code: string;
      currency: string;
      total_amount: string | number;
      status: OrderStatus;
      carrier: string | null;
      tracking_code: string | null;
      rejection_reason: string | null;
      cancellation_reason: string | null;
      idempotency_key: string | null;
      fulfilment_started_at_utc: Date | string | null;
      created_at_utc: Date | string;
      updated_at_utc: Date | string;
    }>(
      `SELECT id, order_number, customer_id, customer_name, customer_email,
              shipping_street, shipping_city, shipping_country, shipping_postal_code,
              currency, total_amount, status, carrier, tracking_code,
              rejection_reason, cancellation_reason, idempotency_key, fulfilment_started_at_utc,
              created_at_utc, updated_at_utc
       FROM orders.orders
       WHERE id = $1::uuid
       FOR UPDATE`,
      [id],
    );
    const head = headRes.rows[0];
    if (!head) {
      return null;
    }

    const itemRes = await this.tx.client.query<{
      id: string;
      order_id: string;
      product_id: string;
      sku: string;
      product_name: string;
      quantity: number | string;
      unit_price: string | number;
      line_total: string | number;
    }>(
      `SELECT id, order_id, product_id, sku, product_name, quantity, unit_price, line_total
       FROM orders.order_items
       WHERE order_id = $1::uuid
       ORDER BY sku ASC`,
      [id],
    );

    const items: OrderItem[] = itemRes.rows.map((r) => ({
      id: r.id,
      orderId: r.order_id,
      productId: r.product_id,
      sku: r.sku,
      productName: r.product_name,
      quantity: Number(r.quantity),
      unitPrice: Number(r.unit_price),
      lineTotal: Number(r.line_total),
    }));

    return Order.rehydrate({
      id: head.id,
      orderNumber: head.order_number,
      customerId: head.customer_id,
      customerName: head.customer_name,
      customerEmail: head.customer_email,
      shippingStreet: head.shipping_street,
      shippingCity: head.shipping_city,
      shippingCountry: head.shipping_country,
      shippingPostalCode: head.shipping_postal_code,
      currency: head.currency,
      totalAmount: Number(head.total_amount),
      status: head.status,
      carrier: head.carrier,
      trackingCode: head.tracking_code,
      rejectionReason: head.rejection_reason,
      cancellationReason: head.cancellation_reason,
      idempotencyKey: head.idempotency_key,
      fulfilmentStartedAtUtc: head.fulfilment_started_at_utc === null ? null : new Date(head.fulfilment_started_at_utc),
      createdAtUtc: new Date(head.created_at_utc),
      updatedAtUtc: new Date(head.updated_at_utc),
      items,
    });
  }

  public async insertOrder(order: Order): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO orders.orders (
         id, order_number, customer_id, customer_name, customer_email,
         shipping_street, shipping_city, shipping_country, shipping_postal_code,
         currency, total_amount, status, carrier, tracking_code,
         rejection_reason, cancellation_reason, idempotency_key, fulfilment_started_at_utc,
         created_at_utc, updated_at_utc
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
      [
        order.id,
        order.orderNumber,
        order.customerId,
        order.customerName,
        order.customerEmail,
        order.shippingStreet,
        order.shippingCity,
        order.shippingCountry,
        order.shippingPostalCode,
        order.currency,
        order.totalAmount,
        order.status,
        order.carrier,
        order.trackingCode,
        order.rejectionReason,
        order.cancellationReason,
        order.idempotencyKey,
        order.fulfilmentStartedAtUtc,
        order.createdAtUtc,
        order.updatedAtUtc,
      ],
    );

    // All lines in one statement: one round trip whatever the size of the order.
    const items = order.items;
    await this.tx.client.query(
      `INSERT INTO orders.order_items (id, order_id, product_id, sku, product_name, quantity, unit_price, line_total)
       SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::uuid[]), unnest($4::varchar[]),
              unnest($5::varchar[]), unnest($6::int[]), unnest($7::numeric[]), unnest($8::numeric[])`,
      [
        items.map((i) => i.id),
        items.map((i) => i.orderId),
        items.map((i) => i.productId),
        items.map((i) => i.sku),
        items.map((i) => i.productName),
        items.map((i) => i.quantity),
        items.map((i) => i.unitPrice),
        items.map((i) => i.lineTotal),
      ],
    );

    await insertOutboxMessages(this.tx, this.schemaName, [order], this.wakeupSignal);
  }

  public async updateOrder(order: Order): Promise<void> {
    await this.tx.client.query(
      `UPDATE orders.orders
       SET status = $2,
           carrier = $3,
           tracking_code = $4,
           rejection_reason = $5,
           cancellation_reason = $6,
           fulfilment_started_at_utc = $7,
           updated_at_utc = $8
       WHERE id = $1::uuid`,
      [
        order.id,
        order.status,
        order.carrier,
        order.trackingCode,
        order.rejectionReason,
        order.cancellationReason,
        order.fulfilmentStartedAtUtc,
        order.updatedAtUtc,
      ],
    );

    await insertOutboxMessages(this.tx, this.schemaName, [order], this.wakeupSignal);
  }
}
