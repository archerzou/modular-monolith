import { type OutboxWakeupSignal, insertOutboxMessages } from "../../../common/outbox/outbox.js";
import { type PgPool, type SchemaTransactionContext, runInSchemaTransaction } from "../../../common/database.js";
import { type PurchaseOrder, type ReservationStatus, StockItem, type StockMovement, StockReservation, type StockReservationLine } from "../domain/index.js";
import { INVENTORY_SCHEMA } from "./schema.js";

interface StockItemDbRow {
  id: string;
  product_id: string;
  sku: string;
  product_name: string;
  quantity_on_hand: number | string;
  quantity_reserved: number | string;
  reorder_threshold: number | string;
  is_discontinued: boolean;
  updated_at_utc: Date | string;
  xmin?: string;
}

/** The inventory module database: runs a unit of work inside one `inventory` schema transaction. */
export class InventoryDb {
  public constructor(
    private readonly pool: PgPool,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  public async runInTransaction<T>(work: (tx: InventoryTransaction) => Promise<T>): Promise<T> {
    return runInSchemaTransaction(this.pool, INVENTORY_SCHEMA, (tx) => work(new InventoryTransaction(tx, this.wakeupSignal)));
  }
}

/** Reads and writes for one open `inventory` schema transaction. */
export class InventoryTransaction {
  private readonly schemaName = INVENTORY_SCHEMA;

  public constructor(
    private readonly tx: SchemaTransactionContext,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  public async lockOrder(orderId: string): Promise<void> {
    await this.tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))", [orderId]);
  }

  public async isOrderCancelled(orderId: string): Promise<boolean> {
    const result = await this.tx.client.query("SELECT 1 FROM inventory.cancelled_orders WHERE order_id = $1", [orderId]);
    return result.rows.length > 0;
  }

  public async recordCancellation(orderId: string): Promise<void> {
    await this.tx.client.query("INSERT INTO inventory.cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING", [orderId]);
  }

  public async lockProduct(productId: string): Promise<void> {
    await this.tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))", [productId]);
  }

  public async isProductDiscontinued(productId: string): Promise<boolean> {
    const result = await this.tx.client.query("SELECT 1 FROM inventory.discontinued_products WHERE product_id = $1", [productId]);
    return result.rows.length > 0;
  }

  public async recordDiscontinuation(productId: string): Promise<void> {
    await this.tx.client.query(
      "INSERT INTO inventory.discontinued_products (product_id) VALUES ($1) ON CONFLICT (product_id) DO NOTHING",
      [productId],
    );
  }

  public async getByProductId(productId: string): Promise<StockItem | null> {
    const res = await this.tx.client.query<StockItemDbRow>(
      `SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved,
              reorder_threshold, is_discontinued, updated_at_utc, xmin::text AS xmin
       FROM inventory.stock_items
       WHERE product_id = $1::uuid`,
      [productId],
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    return this.mapStockItem(row);
  }

  public async getByProductIdsForUpdate(
    productIds: readonly string[],
  ): Promise<ReadonlyMap<string, StockItem>> {
    if (productIds.length === 0) {
      return new Map();
    }
    const orderedIds = Array.from(new Set(productIds.map((p) => p.toLowerCase()))).sort();
    const res = await this.tx.client.query<StockItemDbRow>(
      `SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved,
              reorder_threshold, is_discontinued, updated_at_utc, xmin::text AS xmin
       FROM inventory.stock_items
       WHERE product_id = ANY($1::uuid[])
       ORDER BY product_id
       FOR UPDATE`,
      [orderedIds],
    );

    const map = new Map<string, StockItem>();
    for (const row of res.rows) {
      map.set(row.product_id.toLowerCase(), this.mapStockItem(row));
    }
    return map;
  }

  public async getReservationByOrderId(orderId: string): Promise<StockReservation | null> {
    const headRes = await this.tx.client.query<{
      id: string;
      order_id: string;
      order_number: string;
      recipient_name: string;
      shipping_street: string;
      shipping_city: string;
      shipping_country: string;
      shipping_postal_code: string;
      status: ReservationStatus;
      rejection_reason: string | null;
      created_at_utc: Date | string;
      updated_at_utc: Date | string;
    }>(
      `SELECT id, order_id, order_number, recipient_name, shipping_street, shipping_city,
              shipping_country, shipping_postal_code, status, rejection_reason,
              created_at_utc, updated_at_utc
       FROM inventory.stock_reservations
       WHERE order_id = $1::uuid
       FOR UPDATE`,
      [orderId],
    );
    const head = headRes.rows[0];
    if (!head) {
      return null;
    }

    const lineRes = await this.tx.client.query<{
      id: string;
      stock_reservation_id: string;
      product_id: string;
      sku: string;
      product_name: string;
      quantity: number | string;
    }>(
      `SELECT id, stock_reservation_id, product_id, sku, product_name, quantity
       FROM inventory.stock_reservation_lines
       WHERE stock_reservation_id = $1::uuid`,
      [head.id],
    );

    const lines: StockReservationLine[] = lineRes.rows.map((l) => ({
      id: l.id,
      stockReservationId: l.stock_reservation_id,
      productId: l.product_id,
      sku: l.sku,
      productName: l.product_name,
      quantity: Number(l.quantity),
    }));

    return StockReservation.rehydrate({
      id: head.id,
      orderId: head.order_id,
      orderNumber: head.order_number,
      recipientName: head.recipient_name,
      shippingStreet: head.shipping_street,
      shippingCity: head.shipping_city,
      shippingCountry: head.shipping_country,
      shippingPostalCode: head.shipping_postal_code,
      status: head.status,
      rejectionReason: head.rejection_reason,
      createdAtUtc: new Date(head.created_at_utc),
      updatedAtUtc: new Date(head.updated_at_utc),
      lines,
    });
  }

  public async insertStockItem(item: StockItem): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO inventory.stock_items (
         id, product_id, sku, product_name, quantity_on_hand, quantity_reserved,
         reorder_threshold, is_discontinued, updated_at_utc
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        item.id,
        item.productId,
        item.sku,
        item.productName,
        item.quantityOnHand,
        item.quantityReserved,
        item.reorderThreshold,
        item.isDiscontinued,
        item.updatedAtUtc,
      ],
    );
    await insertOutboxMessages(this.tx, this.schemaName, [item], this.wakeupSignal);
  }

  public async updateStockItem(item: StockItem): Promise<void> {
    await this.tx.client.query(
      `UPDATE inventory.stock_items
       SET quantity_on_hand = $2,
           quantity_reserved = $3,
           reorder_threshold = $4,
           is_discontinued = $5,
           updated_at_utc = $6
       WHERE id = $1::uuid`,
      [
        item.id,
        item.quantityOnHand,
        item.quantityReserved,
        item.reorderThreshold,
        item.isDiscontinued,
        item.updatedAtUtc,
      ],
    );
    await insertOutboxMessages(this.tx, this.schemaName, [item], this.wakeupSignal);
  }

  /**
   * Writes the stock rows a multi-line command changed and their movements: one UPDATE and one INSERT whatever
   * the number of lines. The rows are already locked by getByProductIdsForUpdate.
   */
  public async saveStock(items: readonly StockItem[], movements: readonly StockMovement[]): Promise<void> {
    if (items.length === 0) {
      return;
    }
    await this.tx.client.query(
      `UPDATE inventory.stock_items AS s
       SET quantity_on_hand = v.quantity_on_hand,
           quantity_reserved = v.quantity_reserved,
           reorder_threshold = v.reorder_threshold,
           is_discontinued = v.is_discontinued,
           updated_at_utc = v.updated_at_utc
       FROM (
         SELECT unnest($1::uuid[]) AS id, unnest($2::int[]) AS quantity_on_hand, unnest($3::int[]) AS quantity_reserved,
                unnest($4::int[]) AS reorder_threshold, unnest($5::boolean[]) AS is_discontinued,
                unnest($6::timestamptz[]) AS updated_at_utc
       ) AS v
       WHERE s.id = v.id`,
      [
        items.map((i) => i.id),
        items.map((i) => i.quantityOnHand),
        items.map((i) => i.quantityReserved),
        items.map((i) => i.reorderThreshold),
        items.map((i) => i.isDiscontinued),
        items.map((i) => i.updatedAtUtc),
      ],
    );
    await this.tx.client.query(
      `INSERT INTO inventory.stock_movements (
         id, stock_item_id, product_id, sku, movement_type, quantity_delta, reference, occurred_at_utc
       )
       SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::uuid[]), unnest($4::varchar[]),
              unnest($5::varchar[]), unnest($6::int[]), unnest($7::varchar[]), unnest($8::timestamptz[])`,
      [
        movements.map((m) => m.id),
        movements.map((m) => m.stockItemId),
        movements.map((m) => m.productId),
        movements.map((m) => m.sku),
        movements.map((m) => m.movementType),
        movements.map((m) => m.quantityDelta),
        movements.map((m) => m.reference),
        movements.map((m) => m.occurredAtUtc),
      ],
    );
    await insertOutboxMessages(this.tx, this.schemaName, items, this.wakeupSignal);
  }

  public async insertMovement(movement: StockMovement): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO inventory.stock_movements (
         id, stock_item_id, product_id, sku, movement_type, quantity_delta, reference, occurred_at_utc
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        movement.id,
        movement.stockItemId,
        movement.productId,
        movement.sku,
        movement.movementType,
        movement.quantityDelta,
        movement.reference,
        movement.occurredAtUtc,
      ],
    );
  }

  public async insertReservation(reservation: StockReservation): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO inventory.stock_reservations (
         id, order_id, order_number, recipient_name, shipping_street, shipping_city,
         shipping_country, shipping_postal_code, status, rejection_reason, created_at_utc, updated_at_utc
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        reservation.id,
        reservation.orderId,
        reservation.orderNumber,
        reservation.recipientName,
        reservation.shippingStreet,
        reservation.shippingCity,
        reservation.shippingCountry,
        reservation.shippingPostalCode,
        reservation.status,
        reservation.rejectionReason,
        reservation.createdAtUtc,
        reservation.updatedAtUtc,
      ],
    );

    // All lines in one statement: one round trip whatever the size of the order.
    const lines = reservation.lines;
    if (lines.length > 0) {
      await this.tx.client.query(
        `INSERT INTO inventory.stock_reservation_lines (id, stock_reservation_id, product_id, sku, product_name, quantity)
         SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::uuid[]),
                unnest($4::varchar[]), unnest($5::varchar[]), unnest($6::int[])`,
        [
          lines.map((l) => l.id),
          lines.map((l) => l.stockReservationId),
          lines.map((l) => l.productId),
          lines.map((l) => l.sku),
          lines.map((l) => l.productName),
          lines.map((l) => l.quantity),
        ],
      );
    }

    await insertOutboxMessages(this.tx, this.schemaName, [reservation], this.wakeupSignal);
  }

  public async updateReservation(reservation: StockReservation): Promise<void> {
    await this.tx.client.query(
      `UPDATE inventory.stock_reservations
       SET status = $2,
           rejection_reason = $3,
           updated_at_utc = $4
       WHERE id = $1::uuid`,
      [reservation.id, reservation.status, reservation.rejectionReason, reservation.updatedAtUtc],
    );
    await insertOutboxMessages(this.tx, this.schemaName, [reservation], this.wakeupSignal);
  }

  private mapStockItem(row: StockItemDbRow): StockItem {
    return StockItem.rehydrate({
      id: row.id,
      productId: row.product_id,
      sku: row.sku,
      productName: row.product_name,
      quantityOnHand: Number(row.quantity_on_hand),
      quantityReserved: Number(row.quantity_reserved),
      reorderThreshold: Number(row.reorder_threshold),
      isDiscontinued: Boolean(row.is_discontinued),
      updatedAtUtc: new Date(row.updated_at_utc),
      rowXmin: row.xmin ?? null,
    });
  }

  public async insertPurchaseOrder(order: PurchaseOrder): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO inventory.purchase_orders
         (id, product_id, supplier, ordered_quantity, received_quantity, status, created_at_utc, updated_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [order.id, order.productId, order.supplier, order.orderedQuantity, order.receivedQuantity,
       order.status, order.createdAtUtc, order.updatedAtUtc],
    );
  }

  public async getPurchaseOrderForUpdate(id: string): Promise<PurchaseOrder | null> {
    const result = await this.tx.client.query<PurchaseOrder>(
      `SELECT id, product_id AS "productId", supplier, ordered_quantity AS "orderedQuantity",
              received_quantity AS "receivedQuantity", status, created_at_utc AS "createdAtUtc",
              updated_at_utc AS "updatedAtUtc"
       FROM inventory.purchase_orders WHERE id = $1 FOR UPDATE`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  public async updatePurchaseOrder(order: PurchaseOrder): Promise<void> {
    await this.tx.client.query(
      `UPDATE inventory.purchase_orders SET received_quantity = $2, status = $3, updated_at_utc = $4
       WHERE id = $1`,
      [order.id, order.receivedQuantity, order.status, order.updatedAtUtc],
    );
  }

  public async getReceiptQuantity(id: string, reference: string): Promise<number | null> {
    const result = await this.tx.client.query<{ quantity: number }>(
      `SELECT quantity FROM inventory.purchase_order_receipts
       WHERE purchase_order_id = $1 AND receipt_reference = $2`,
      [id, reference],
    );
    return result.rows[0]?.quantity ?? null;
  }

  public async insertReceipt(id: string, reference: string, quantity: number): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO inventory.purchase_order_receipts (purchase_order_id, receipt_reference, quantity)
       VALUES ($1, $2, $3)`,
      [id, reference, quantity],
    );
  }
}
