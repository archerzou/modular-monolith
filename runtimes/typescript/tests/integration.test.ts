import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type AppRuntimeInstance, bootstrapModularMonolithApp } from "../src/api/app.js";
import { type IIntegrationEvent } from "../src/common/event-bus/events.js";
import { getSpanExporter, setSpanExporter } from "../src/common/telemetry.js";
import { newUuid } from "../src/common/domain/index.js";
import { HmacJwtProvider } from "../src/common/auth/jwt.js";
import { createIdempotentIntegrationEventHandler } from "../src/common/inbox/inbox.js";
import { createPgPool, type PgPool, type PgPoolClient, runInSchemaTransaction, verifyZeroPublicSchemaTables } from "../src/common/database.js";
import { createEventBus } from "../src/common/event-bus/create-event-bus.js";
import type { IDomainEvent } from "../src/common/domain/index.js";
import { ModuleOutboxProcessor, OutboxActivityTracker, OutboxSerializerRegistry, OutboxWakeupSignal } from "../src/common/outbox/outbox.js";
import { loadAppConfig, parseDatabaseConnection } from "../src/common/config.js";
import { createOrderCancelledIntegrationEvent, createOrderPlacedIntegrationEvent } from "../src/modules/orders/contracts/index.js";
import { createShipmentDeliveredIntegrationEvent, createShipmentDispatchedIntegrationEvent } from "../src/modules/shipments/contracts/index.js";
import { createProductDiscontinuedIntegrationEvent, createProductPublishedIntegrationEvent } from "../src/modules/catalog/contracts/index.js";
import { InventoryDb } from "../src/modules/inventory/database/inventory-db.js";
import { MarkStockDiscontinuedCommandHandler } from "../src/modules/inventory/features/mark-stock-discontinued.js";
import { ProvisionStockItemCommandHandler } from "../src/modules/inventory/features/provision-stock-item.js";
import { OrdersDb } from "../src/modules/orders/database/orders-db.js";
import { Customer } from "../src/modules/orders/domain/index.js";
import { createOrdersUserProfileUpdatedIntegrationEventHandler } from "../src/modules/orders/features/update-customer-profile.js";
import { createOrdersUserRegisteredIntegrationEventHandler, UpsertCustomerCommandHandler } from "../src/modules/orders/features/upsert-customer.js";
import { createUserProfileUpdatedIntegrationEvent, createUserRegisteredIntegrationEvent } from "../src/modules/users/contracts/index.js";
import { UsersDb } from "../src/modules/users/database/users-db.js";
import { UpdateUserProfileCommandHandler } from "../src/modules/users/features/update-user-profile.js";
import { ChangeUserRoleCommandHandler } from "../src/modules/users/features/change-user-role.js";
import { InMemoryCacheService } from "../src/common/auth/cache.js";

const TEST_DATABASE_URL = process.env["APP_TEST_DATABASE_URL"]?.trim() ?? "";
// Shared settings: the transport comes from APP_TEST_EVENT_BUS (InMemory by default, or RabbitMq).
const TEST_TRANSPORT_ENV: Record<string, string> = {
  EventBus__Transport: process.env["APP_TEST_EVENT_BUS"]?.trim() || "InMemory",
  EventBus__RabbitMq__ConnectionString: process.env["APP_TEST_RABBITMQ_URL"]?.trim() || "amqp://guest:guest@localhost:5672/",
  Outbox__RetryDelaySeconds: "0",
  RateLimiting__AuthPermitLimit: "10000",
};

async function drainAsyncPipeline(runtime: AppRuntimeInstance, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let consecutiveIdle = 0;

  while (Date.now() < deadline) {
    let processed = 0;
    for (const processor of runtime.outboxProcessors) {
      processed += await processor.processBatch();
    }
    const busIdle = await runtime.eventBusDiagnostics.waitForIdle(100);
    if (processed === 0 && busIdle) {
      consecutiveIdle += 1;
      if (consecutiveIdle >= 2) {
        return;
      }
    } else {
      consecutiveIdle = 0;
    }
    await delay(20);
  }
}

async function reqJson<T = Record<string, unknown>>(
  runtime: AppRuntimeInstance,
  method: string,
  path: string,
  options: {
    token?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) {
    headers["Authorization"] = `Bearer ${options.token}`;
  }

  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["Content-Type"] = "application/json";
  }

  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    init.body = body;
  }

  const response = await runtime.app.request(path, init);
  const text = await response.text();
  const data = (text.length > 0 ? JSON.parse(text) : null) as T;
  return { status: response.status, data, headers: response.headers };
}

/** Inventory owns stock levels: a published product starts empty until the warehouse counts it in. */
async function stockProduct(
  runtime: AppRuntimeInstance,
  warehouseToken: string,
  productId: string,
  quantity: number,
  reorderThreshold: number,
): Promise<void> {
  const res = await reqJson(runtime, "PUT", `/api/inventory/stock/${productId}/adjust`, {
    token: warehouseToken,
    body: { quantityDelta: quantity, reorderThreshold, reason: "Opening stock" },
  });
  assert.equal(res.status, 204, `Stocking ${productId} failed: ${JSON.stringify(res.data)}`);
}

async function login(
  runtime: AppRuntimeInstance,
  email: string,
  password: string,
): Promise<{
  accessToken: string;
  userId: string;
  email: string;
  roles: string[];
  permissions: string[];
}> {
  const res = await reqJson<{
    accessToken: string;
    userId: string;
    email: string;
    roles: string[];
    permissions: string[];
  }>(runtime, "POST", "/api/users/login", { body: { email, password } });
  assert.equal(res.status, 200, `Login failed for ${email}: ${JSON.stringify(res.data)}`);
  return res.data;
}

/** Waits until another session is blocked on a lock while running a statement that mentions `tableFragment`. */
async function waitForLockWait(pool: PgPool, tableFragment: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const waiting = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1 AND pid <> pg_backend_pid()",
      [`%${tableFragment}%`],
    );
    if (waiting.rows.length > 0) {
      return;
    }
    assert.ok(Date.now() < deadline, `Expected a statement on ${tableFragment} to wait for a lock`);
    await delay(10);
  }
}

/**
 * Locks the row `id` of `table` in another transaction, starts `work`, waits until it blocks on that lock, then runs
 * `concurrentWrite` in the holding transaction and commits it, so `work` resumes after a concurrent change.
 */
async function holdRowWhile<T>(
  pool: PgPool,
  id: string,
  table: string,
  work: () => Promise<T>,
  concurrentWrite: (holder: PgPoolClient) => Promise<void>,
): Promise<T> {
  const holder = await pool.connect();
  let pending: Promise<T> | undefined;
  try {
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM ${table} WHERE id = $1::uuid FOR UPDATE`, [id]);
    pending = work();
    await waitForLockWait(pool, table);
    await concurrentWrite(holder);
    await holder.query("COMMIT");
    return await pending;
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await pending?.catch(() => undefined);
  }
}

describe(
  "TypeScript Full-Stack PostgreSQL Integration Tests",
  { skip: TEST_DATABASE_URL.length === 0 },
  () => {
    let runtime: AppRuntimeInstance;
    let adminToken: string;
    let catalogToken: string;
    let warehouseToken: string;
    let buyerToken: string;
    let buyerUserId: string;

    before(async () => {
      const config = loadAppConfig({
        ...TEST_TRANSPORT_ENV,
        DATABASE_URL: TEST_DATABASE_URL,
        Database__ApplyMigrationsOnStartup: "true",
        ASPNETCORE_ENVIRONMENT: "Development",
        Database__SeedDemoData: "true",
        Authentication__Mode: "LocalJwt",
        Jwt__Issuer: "modular-monolith-api",
        Jwt__Audience: "modular-monolith-web",
        Jwt__SecretKey:
          "modular-monolith-integration-test-hs512-jwt-signing-key-at-least-64-bytes-2026!",
        Jwt__ExpirationInMinutes: "60",
        EventBus__ChannelCapacity: "128",
        EventBus__MaxDeliveryAttempts: "2",
        EventBus__InitialRetryDelayMs: "10",
      });

      runtime = await bootstrapModularMonolithApp(config);
      await drainAsyncPipeline(runtime);

      const adminAuth = await login(runtime, "admin@example.com", "Demo!Admin123");
      adminToken = adminAuth.accessToken;
      catalogToken = (await login(runtime, "catalog@example.com", "Demo!Catalog123")).accessToken;
      warehouseToken = (await login(runtime, "warehouse@example.com", "Demo!Warehouse123"))
        .accessToken;
      const buyerAuth = await login(runtime, "buyer@example.com", "Demo!Buyer123");
      buyerToken = buyerAuth.accessToken;
      buyerUserId = buyerAuth.userId;
    });

    after(async () => {
      if (runtime) {
        await runtime.shutdown();
      }
    });

    it("review hardening: idempotent orders, cancel/dispatch race, retention and customer permissions", async () => {
      const categoryRes = await reqJson<{ categoryId: string }>(runtime, "POST", "/api/catalog/categories", {
        token: catalogToken,
        body: { slug: `hardening-${newUuid().slice(-8)}`, name: "Hardening" },
      });
      const createProduct = async (stock: number): Promise<string> => {
        const created = await reqJson<{ productId: string }>(runtime, "POST", "/api/catalog/products", {
          token: catalogToken,
          body: {
            categoryId: categoryRes.data.categoryId, sku: `HRD-${newUuid().slice(-12).toUpperCase()}`,
            name: "Hardening", unitPrice: 10, currency: "USD", weightGrams: 100, publishImmediately: true,
          },
        });
        assert.equal(created.status, 201);
        await drainAsyncPipeline(runtime);
        await stockProduct(runtime, warehouseToken, created.data.productId, stock, 1);
        return created.data.productId;
      };
      const placeOrder = (productId: string, key: string | null, quantity: number) =>
        reqJson<{ orderId: string }>(runtime, "POST", "/api/orders", {
          token: buyerToken,
          ...(key === null ? {} : { headers: { "Idempotency-Key": key } }),
          body: {
            recipientName: "Dock", shippingStreet: "1 Main", shippingCity: "Austin", shippingCountry: "USA",
            shippingPostalCode: "78701", items: [{ productId, quantity }],
          },
        });
      const stockOf = async (productId: string): Promise<[number, number]> => {
        const item = await reqJson<{ quantityOnHand: number; quantityReserved: number }>(
          runtime, "GET", `/api/inventory/stock/${productId}`,
        );
        return [item.data.quantityOnHand, item.data.quantityReserved];
      };

      // A retried checkout with the same Idempotency-Key gets the first order, even when retries race.
      const productId = await createProduct(10);
      const key = `checkout-${newUuid()}`;
      const attempts = await Promise.all([1, 2, 3, 4].map(() => placeOrder(productId, key, 1)));
      assert.deepEqual(attempts.map((a) => a.status), [201, 201, 201, 201]);
      assert.equal(new Set(attempts.map((a) => a.data.orderId)).size, 1);
      const stored = await runtime.pool.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM orders.orders WHERE idempotency_key = $1", [key],
      );
      assert.equal(stored.rows[0]?.count, 1);
      const other = await placeOrder(productId, `${key}-2`, 1);
      assert.equal(other.status, 201);
      assert.notEqual(other.data.orderId, attempts[0]?.data.orderId);
      assert.equal((await placeOrder(productId, "k".repeat(101), 1)).status, 400);
      const placed = await reqJson<{ orderNumber: string }>(runtime, "GET", `/api/orders/${attempts[0]?.data.orderId}`, {
        token: buyerToken,
      });
      assert.match(placed.data.orderNumber, /^ORD-\d{8}-[0-9A-F]{12}$/);

      // Once picking starts the order can no longer be cancelled, and dispatch takes the reserved stock.
      const pickedProduct = await createProduct(4);
      const picked = await placeOrder(pickedProduct, null, 2);
      assert.equal(picked.status, 201);
      await drainAsyncPipeline(runtime);
      const shipments = await reqJson<{ items: Array<{ id: string; orderId: string; shipmentNumber: string }> }>(
        runtime, "GET", "/api/shipments?pageSize=100", { token: warehouseToken },
      );
      const shipment = shipments.data.items.find((s) => s.orderId === picked.data.orderId);
      assert.ok(shipment, "Expected a shipment for the order");
      assert.match(shipment.shipmentNumber, /^SHP-\d{8}-[0-9A-F]{12}$/);
      assert.equal((await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/start-picking`, { token: warehouseToken })).status, 204);
      await drainAsyncPipeline(runtime);
      const refused = await reqJson<{ title: string }>(runtime, "POST", `/api/orders/${picked.data.orderId}/cancel`, {
        token: buyerToken,
        body: { reason: "Changed my mind" },
      });
      assert.equal(refused.status, 409);
      assert.equal(refused.data.title, "Orders.FulfilmentStarted");
      assert.equal((await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/dispatch`, {
        token: warehouseToken,
        body: { carrier: "DHL" },
      })).status, 204);
      await drainAsyncPipeline(runtime);
      assert.deepEqual(await stockOf(pickedProduct), [2, 0]);

      // A dispatch that lands after the cancellation released the hold takes only on-hand stock, once.
      const raceProduct = await createProduct(10);
      const placedEvent = (orderId: string, quantity: number) =>
        createOrderPlacedIntegrationEvent({
          id: newUuid(), occurredOnUtc: new Date(), orderId, orderNumber: "ORD-RACE", customerId: newUuid(),
          customerName: "Race", customerEmail: "race@example.com", shippingStreet: "1 Main", shippingCity: "Austin",
          shippingCountry: "USA", shippingPostalCode: "78701",
          items: [{ productId: raceProduct, sku: "RACE", productName: "Race", quantity, unitPrice: 1 }],
        });
      const publish = async (event: IIntegrationEvent): Promise<void> => {
        await runtime.eventBus.publish(event);
        await drainAsyncPipeline(runtime);
      };
      const cancelled = newUuid();
      await publish(placedEvent(cancelled, 3));
      await publish(placedEvent(newUuid(), 4));
      await publish(createOrderCancelledIntegrationEvent({
        id: newUuid(), occurredOnUtc: new Date(), orderId: cancelled, orderNumber: "ORD-RACE", reason: "late",
      }));
      const dispatched = (): IIntegrationEvent => createShipmentDispatchedIntegrationEvent({
        id: newUuid(), occurredOnUtc: new Date(), shipmentId: newUuid(), shipmentNumber: "SHP-RACE",
        orderId: cancelled, carrier: "DHL", trackingCode: "TRK-RACE",
      });
      await publish(dispatched());
      await publish(dispatched());
      assert.deepEqual(await stockOf(raceProduct), [7, 4]);

      // Retention deletes only processed messages past Outbox__RetentionDays.
      const ids = [newUuid(), newUuid(), newUuid(), newUuid(), newUuid()];
      const [expiredOutbox, freshOutbox, pending, expiredInbox, freshInbox] = ids;
      const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      await runtime.pool.query(
        `INSERT INTO catalog.outbox_messages (id, type, content, occurred_on_utc, processed_on_utc, attempt_count)
         VALUES ($1, 't', '{}', $4, $4, 0), ($2, 't', '{}', now(), now(), 0), ($3, 't', '{}', $4, NULL, 10)`,
        [expiredOutbox, freshOutbox, pending, old],
      );
      await runtime.pool.query("INSERT INTO catalog.outbox_message_consumers (outbox_message_id, name) VALUES ($1, 'c')", [expiredOutbox]);
      await runtime.pool.query(
        `INSERT INTO catalog.inbox_messages (id, type, content, occurred_on_utc, processed_on_utc)
         VALUES ($1, 't', '{}', $3, $3), ($2, 't', '{}', now(), now())`,
        [expiredInbox, freshInbox, old],
      );
      await runtime.pool.query("INSERT INTO catalog.inbox_message_consumers (inbox_message_id, name) VALUES ($1, 'c')", [expiredInbox]);
      let purged = 0;
      for (const processor of runtime.outboxProcessors) {
        purged += await processor.purgeExpired();
      }
      assert.ok(purged >= 2, `expected the two expired messages purged, got ${purged}`);
      const remaining = await runtime.pool.query<{ count: number }>(
        `SELECT ((SELECT COUNT(*) FROM catalog.outbox_messages WHERE id = ANY($1::uuid[])) +
                 (SELECT COUNT(*) FROM catalog.inbox_messages WHERE id = ANY($1::uuid[])) +
                 (SELECT COUNT(*) FROM catalog.outbox_message_consumers WHERE outbox_message_id = ANY($1::uuid[])) +
                 (SELECT COUNT(*) FROM catalog.inbox_message_consumers WHERE inbox_message_id = ANY($1::uuid[])))::int AS count`,
        [ids],
      );
      assert.equal(remaining.rows[0]?.count, 3);
      await runtime.pool.query("DELETE FROM catalog.outbox_messages WHERE id = ANY($1::uuid[])", [[freshOutbox, pending]]);

      // Customers see their own orders and shipments, not the warehouse ledger.
      assert.equal((await reqJson(runtime, "GET", "/api/inventory/movements", { token: buyerToken })).status, 403);
    });

    it("a dispatched event handled after delivered still stores the carrier and tracking code", async () => {
      const category = await reqJson<{ categoryId: string }>(runtime, "POST", "/api/catalog/categories", {
        token: catalogToken,
        body: { slug: `late-dispatch-${newUuid().slice(-8)}`, name: "Late dispatch" },
      });
      const product = await reqJson<{ productId: string }>(runtime, "POST", "/api/catalog/products", {
        token: catalogToken,
        body: {
          categoryId: category.data.categoryId, sku: `LTD-${newUuid().slice(-12).toUpperCase()}`,
          name: "Late dispatch", unitPrice: 10, currency: "USD", weightGrams: 100, publishImmediately: true,
        },
      });
      assert.equal(product.status, 201);
      await drainAsyncPipeline(runtime);
      await stockProduct(runtime, warehouseToken, product.data.productId, 5, 1);
      const placed = await reqJson<{ orderId: string }>(runtime, "POST", "/api/orders", {
        token: buyerToken,
        body: {
          recipientName: "Dock", shippingStreet: "1 Main", shippingCity: "Austin", shippingCountry: "USA",
          shippingPostalCode: "78701", items: [{ productId: product.data.productId, quantity: 1 }],
        },
      });
      assert.equal(placed.status, 201);
      await drainAsyncPipeline(runtime);
      const orderId = placed.data.orderId;

      const stored = async () => {
        const res = await runtime.pool.query<{ status: string; carrier: string | null; tracking_code: string | null; updated_at_utc: Date }>(
          "SELECT status, carrier, tracking_code, updated_at_utc FROM orders.orders WHERE id = $1::uuid", [orderId],
        );
        const row = res.rows[0];
        assert.ok(row, "Expected the order row");
        return row;
      };
      const publish = async (event: IIntegrationEvent): Promise<void> => {
        await runtime.eventBus.publish(event);
        await drainAsyncPipeline(runtime);
      };
      const shipmentId = newUuid();
      const dispatched = (carrier: string, trackingCode: string): IIntegrationEvent =>
        createShipmentDispatchedIntegrationEvent({
          id: newUuid(), occurredOnUtc: new Date(), shipmentId, shipmentNumber: "SHP-LATE", orderId, carrier, trackingCode,
        });
      assert.equal((await stored()).status, "Confirmed");

      await publish(createShipmentDeliveredIntegrationEvent({
        id: newUuid(), occurredOnUtc: new Date(), shipmentId, shipmentNumber: "SHP-LATE", orderId, deliveredAtUtc: new Date(),
      }));
      const delivered = await stored();
      assert.deepEqual([delivered.status, delivered.carrier, delivered.tracking_code], ["Delivered", null, null]);

      await publish(dispatched("DHL", "TRK-LATE"));
      const completed = await stored();
      assert.deepEqual([completed.status, completed.carrier, completed.tracking_code], ["Delivered", "DHL", "TRK-LATE"]);
      assert.ok(completed.updated_at_utc.getTime() >= delivered.updated_at_utc.getTime());

      // A second dispatched event with other values does not replace the stored ones.
      await publish(dispatched("UPS", "TRK-OTHER"));
      const order = await reqJson<{ status: string; carrier: string | null; trackingCode: string | null }>(
        runtime, "GET", `/api/orders/${orderId}`, { token: buyerToken },
      );
      assert.deepEqual([order.data.status, order.data.carrier, order.data.trackingCode], ["Delivered", "DHL", "TRK-LATE"]);
      assert.equal((await stored()).updated_at_utc.getTime(), completed.updated_at_utc.getTime());
    });

    it("a stock item ends up discontinued whichever of published and discontinued is handled first", async () => {
      const db = new InventoryDb(runtime.pool, new OutboxWakeupSignal());
      const provision = new ProvisionStockItemCommandHandler({ db, clock: () => new Date() });
      const discontinue = new MarkStockDiscontinuedCommandHandler({ db, clock: () => new Date() });
      const published = async (productId: string, sku: string): Promise<void> => {
        const res = await provision.handle({ productId, sku, productName: "Any order", initialQuantity: 7, reorderThreshold: 2 });
        assert.equal(res.isSuccess, true);
      };
      const discontinued = async (productId: string): Promise<void> => {
        assert.equal((await discontinue.handle({ productId })).isSuccess, true);
      };
      const stored = async (productId: string) => {
        const items = await runtime.pool.query(
          `SELECT quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued
           FROM inventory.stock_items WHERE product_id = $1::uuid`, [productId],
        );
        const movements = await runtime.pool.query(
          `SELECT movement_type, quantity_delta, reference
           FROM inventory.stock_movements WHERE product_id = $1::uuid`, [productId],
        );
        return { items: items.rows, movements: movements.rows };
      };
      const sku = (): string => `ANY-${newUuid().slice(-12).toUpperCase()}`;

      // In order: published, then discontinued.
      const inOrder = newUuid();
      await published(inOrder, sku());
      await discontinued(inOrder);
      const expected = await stored(inOrder);
      assert.deepEqual(expected, {
        items: [{ quantity_on_hand: 7, quantity_reserved: 0, reorder_threshold: 2, is_discontinued: true }],
        movements: [{ movement_type: "InitialStock", quantity_delta: 7, reference: "Opening stock" }],
      });

      // Reversed: discontinued finds no stock item, published provisions it already flagged.
      const reversed = newUuid();
      await discontinued(reversed);
      assert.deepEqual(await stored(reversed), { items: [], movements: [] });
      await published(reversed, sku());
      assert.deepEqual(await stored(reversed), expected);

      // Discontinued handled twice and published handled again after both: still one flagged stock item.
      const repeated = newUuid();
      const repeatedSku = sku();
      await discontinued(repeated);
      await discontinued(repeated);
      await published(repeated, repeatedSku);
      await published(repeated, repeatedSku);
      await discontinued(repeated);
      assert.deepEqual(await stored(repeated), expected);
      const tombstones = await runtime.pool.query(
        "SELECT product_id FROM inventory.discontinued_products WHERE product_id = ANY($1::uuid[])", [[inOrder, reversed, repeated]],
      );
      assert.equal(tombstones.rows.length, 3);

      // Both at once: the per-product lock makes one of them see what the other wrote.
      const raced = Array.from({ length: 12 }, () => ({ productId: newUuid(), sku: sku() }));
      await Promise.all(raced.flatMap((p) => [discontinued(p.productId), published(p.productId, p.sku)]));
      const flagged = await runtime.pool.query<{ is_discontinued: boolean }>(
        "SELECT is_discontinued FROM inventory.stock_items WHERE product_id = ANY($1::uuid[])", [raced.map((p) => p.productId)],
      );
      assert.deepEqual(flagged.rows.map((r) => r.is_discontinued), raced.map(() => true));

      // The same through the bus and the inbox: the discontinued event is delivered before the published one.
      const viaBus = newUuid();
      const busSku = sku();
      await runtime.eventBus.publish(createProductDiscontinuedIntegrationEvent({
        id: newUuid(), occurredOnUtc: new Date(), productId: viaBus, sku: busSku,
      }));
      await drainAsyncPipeline(runtime);
      await runtime.eventBus.publish(createProductPublishedIntegrationEvent({
        id: newUuid(), occurredOnUtc: new Date(), productId: viaBus, sku: busSku, name: "Any order", unitPrice: 10, currency: "USD",
      }));
      await drainAsyncPipeline(runtime);
      const stock = await reqJson<{ isDiscontinued: boolean; quantityOnHand: number }>(
        runtime, "GET", `/api/inventory/stock/${viaBus}`, { token: warehouseToken },
      );
      assert.deepEqual([stock.status, stock.data.isDiscontinued, stock.data.quantityOnHand], [200, true, 0]);
      const restock = await reqJson(runtime, "POST", `/api/inventory/stock/${viaBus}/restock`, {
        token: warehouseToken, body: { quantity: 5, reference: "Should fail" },
      });
      assert.equal(restock.status, 400);
    });

    it("the customer projection keeps the newest profile whichever Users event is handled first", async () => {
      const upsert = new UpsertCustomerCommandHandler({
        db: new OrdersDb(runtime.pool, new OutboxWakeupSignal()),
        clock: () => new Date(),
      });
      const registeredHandler = createOrdersUserRegisteredIntegrationEventHandler(upsert);
      const profileUpdatedHandler = createOrdersUserProfileUpdatedIntegrationEventHandler(upsert);
      const t1 = new Date("2026-12-10T10:00:00.001Z");
      const t2 = new Date("2026-12-10T10:00:00.002Z");
      const t3 = new Date("2026-12-10T10:00:00.003Z");
      const registered = (userId: string, email: string, firstName: string, at: Date) =>
        createUserRegisteredIntegrationEvent({ id: newUuid(), occurredOnUtc: at, userId, email, firstName, lastName: "Hopper" });
      const profileUpdated = (userId: string, email: string, firstName: string, at: Date) =>
        createUserProfileUpdatedIntegrationEvent({ id: newUuid(), occurredOnUtc: at, userId, email, firstName, lastName: "Hopper" });
      const stored = async (userId: string) => {
        const res = await runtime.pool.query<{ email: string; first_name: string; profile_updated_at_utc: Date | null; created_at_utc: Date }>(
          "SELECT email, first_name, last_name, created_at_utc, profile_updated_at_utc FROM orders.customers WHERE id = $1::uuid", [userId],
        );
        return res.rows;
      };
      const profile = async (userId: string) =>
        (await stored(userId)).map((r) => [r.email, r.first_name, r.profile_updated_at_utc?.toISOString() ?? null]);
      const newUser = (): { id: string; email: string } => {
        const id = newUuid();
        return { id, email: `any-order-${id.slice(-12)}@example.com` };
      };

      // Registered (t1), then profile-updated (t2): the updated name.
      const inOrder = newUser();
      await registeredHandler.handle(registered(inOrder.id, inOrder.email, "Grace", t1));
      assert.deepEqual(await profile(inOrder.id), [[inOrder.email, "Grace", t1.toISOString()]]);
      await profileUpdatedHandler.handle(profileUpdated(inOrder.id, inOrder.email, "Admiral", t2));
      assert.deepEqual(await profile(inOrder.id), [[inOrder.email, "Admiral", t2.toISOString()]]);

      // Profile-updated (t2) first, with no customer row: the row is created from the event, normalised like a
      // registration, and the older registration (t1) does not bring the old name back.
      const reversed = newUser();
      await profileUpdatedHandler.handle(profileUpdated(reversed.id, `  ${reversed.email.toUpperCase()} `, " Admiral ", t2));
      assert.deepEqual(await profile(reversed.id), [[reversed.email, "Admiral", t2.toISOString()]]);
      await registeredHandler.handle(registered(reversed.id, reversed.email, "Grace", t1));
      assert.deepEqual(await profile(reversed.id), [[reversed.email, "Admiral", t2.toISOString()]]);

      // Two profile updates in reverse: t3, then the older t2.
      const swapped = newUser();
      await registeredHandler.handle(registered(swapped.id, swapped.email, "Grace", t1));
      await profileUpdatedHandler.handle(profileUpdated(swapped.id, swapped.email, "Rear Admiral", t3));
      await profileUpdatedHandler.handle(profileUpdated(swapped.id, swapped.email, "Admiral", t2));
      assert.deepEqual(await profile(swapped.id), [[swapped.email, "Rear Admiral", t3.toISOString()]]);

      // The row order placement inserts for a customer it does not know yet has no profile timestamp,
      // so the registration replaces its name.
      const fallback = newUser();
      await new OrdersDb(runtime.pool, new OutboxWakeupSignal()).runInTransaction((tx) =>
        tx.insertCustomer(Customer.create({
          id: fallback.id, email: fallback.email, firstName: "any-order", lastName: "", createdAtUtc: new Date(),
        })),
      );
      assert.deepEqual(await profile(fallback.id), [[fallback.email, "any-order", null]]);
      await registeredHandler.handle(registered(fallback.id, fallback.email, "Grace", t1));
      assert.deepEqual(await profile(fallback.id), [[fallback.email, "Grace", t1.toISOString()]]);

      // The same event handled twice leaves the row as it was.
      const again = profileUpdated(inOrder.id, inOrder.email, "Admiral", t2);
      const before = await stored(inOrder.id);
      await profileUpdatedHandler.handle(again);
      await profileUpdatedHandler.handle(again);
      assert.deepEqual(await stored(inOrder.id), before);
      // Another event of the same millisecond, handled later, wins.
      await profileUpdatedHandler.handle(profileUpdated(inOrder.id, inOrder.email, "Commodore", t2));
      assert.deepEqual(await profile(inOrder.id), [[inOrder.email, "Commodore", t2.toISOString()]]);
      const registeredAgain = registered(fallback.id, fallback.email, "Grace", t1);
      const beforeRegistered = await stored(fallback.id);
      await registeredHandler.handle(registeredAgain);
      await registeredHandler.handle(registeredAgain);
      assert.deepEqual(await stored(fallback.id), beforeRegistered);
    });

    it("supplier deliveries are idempotent and partial receipts survive cancellation", async () => {
      const path = "/api/inventory/purchase-orders";
      const token = warehouseToken;
      const stock = await reqJson<{ items: { productId: string; isDiscontinued: boolean; quantityOnHand: number }[] }>(
        runtime, "GET", "/api/inventory/stock",
      );
      const item = stock.data.items.find((s) => !s.isDiscontinued)!;
      const create = (quantity: number) => reqJson<{ purchaseOrderId: string }>(runtime, "POST", path, {
        token, body: { productId: item.productId, supplier: " Northline ", quantity },
      });
      const receive = (id: string, quantity: number, receiptReference: string) =>
        reqJson(runtime, "POST", `${path}/${id}/receive`, { token, body: { quantity, receiptReference } });
      const cancel = (id: string) => reqJson(runtime, "POST", `${path}/${id}/cancel`, { token });

      assert.equal((await reqJson(runtime, "GET", path)).status, 401);
      assert.equal((await reqJson(runtime, "GET", path, { token: buyerToken })).status, 403);
      assert.equal((await reqJson(runtime, "POST", path, { token: buyerToken, body: {
        productId: item.productId, supplier: "Northline", quantity: 1,
      } })).status, 403);
      assert.equal((await create(0)).status, 400);
      assert.equal((await reqJson(runtime, "POST", path, { token, body: {
        productId: newUuid(), supplier: "Northline", quantity: 1,
      } })).status, 404);

      const po = await create(7);
      assert.equal(po.status, 201);
      const id = po.data.purchaseOrderId;
      const delivery = () => receive(id, 3, " Freight 1 ");
      assert.deepEqual((await Promise.all([delivery(), delivery()])).map(r => r.status), [204, 204]);
      assert.equal((await receive(id, 4, "Freight 1")).status, 409);
      assert.equal((await receive(id, 5, "Freight 2")).status, 409);
      assert.equal((await receive(id, 0, "")).status, 400);
      assert.equal((await cancel(id)).status, 204);
      assert.equal((await cancel(id)).status, 204);
      assert.equal((await delivery()).status, 204);
      assert.equal((await receive(id, 1, "Freight 2")).status, 409);

      const second = await create(2);
      const lastId = second.data.purchaseOrderId;
      const competing = await Promise.all([receive(lastId, 2, "A"), receive(lastId, 2, "B")]);
      assert.deepEqual(competing.map(r => r.status).sort(), [204, 409]);
      assert.equal((await cancel(lastId)).status, 409);
      const list = await reqJson<{ items: Array<{
        id: string; status: string; receivedQuantity: number; supplier: string;
      }>; page: number }>(runtime, "GET", path, { token });
      assert.equal(list.data.page, 1);
      assert.equal(list.data.items[0]?.id, lastId);
      assert.equal(list.data.items[0]?.status, "Received");
      const partial = list.data.items.find(p => p.id === id);
      assert.equal(partial?.status, "Cancelled");
      assert.equal(partial?.supplier, "Northline");
      assert.equal(partial?.receivedQuantity, 3);
      const updated = await reqJson<{ quantityOnHand: number }>(runtime, "GET", `/api/inventory/stock/${item.productId}`);
      assert.equal(updated.data.quantityOnHand, item.quantityOnHand + 5);
    });

    it("System endpoints (/health, /ready, /architecture, /demo-personas, /openapi, dead-letters) and auth middleware work end-to-end", async () => {
      const incomingTp = "00-abcdef0123456789abcdef0123456789-0123456789abcdef-01";
      const health = await reqJson<{ status: string }>(runtime, "GET", "/health", {
        headers: { traceparent: incomingTp },
      });
      assert.equal(health.status, 200);
      assert.equal(health.data.status, "Healthy");
      assert.match(health.headers.get("traceparent") ?? "", /^00-abcdef0123456789abcdef0123456789-/);

      // CORS: every response varies on Origin; only an allowed origin is echoed back, and preflights are answered.
      const allowedOrigin = "http://localhost:5173";
      assert.equal(health.headers.get("vary"), "Origin");
      assert.equal(health.headers.get("access-control-allow-origin"), null);
      const corsHealth = await reqJson(runtime, "GET", "/health", { headers: { Origin: allowedOrigin } });
      assert.equal(corsHealth.headers.get("vary"), "Origin");
      assert.equal(corsHealth.headers.get("access-control-allow-origin"), allowedOrigin);
      const foreignHealth = await reqJson(runtime, "GET", "/health", { headers: { Origin: "https://elsewhere.example" } });
      assert.equal(foreignHealth.headers.get("vary"), "Origin");
      assert.equal(foreignHealth.headers.get("access-control-allow-origin"), null);
      const unknownRoute = await reqJson<{ status: number }>(runtime, "GET", "/api/no-such-route");
      assert.equal(unknownRoute.status, 404);
      assert.equal(unknownRoute.headers.get("vary"), "Origin");
      assert.match(unknownRoute.headers.get("content-type") ?? "", /^application\/problem\+json/);
      const unauthorized = await reqJson(runtime, "GET", "/api/orders");
      assert.equal(unauthorized.status, 401);
      assert.equal(unauthorized.headers.get("vary"), "Origin");
      const preflight = await reqJson(runtime, "OPTIONS", "/api/orders", {
        headers: { Origin: allowedOrigin, "Access-Control-Request-Method": "POST" },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), allowedOrigin);
      assert.equal(preflight.headers.get("access-control-allow-methods"), "GET,POST,PUT,DELETE,OPTIONS");
      const bareOptions = await reqJson(runtime, "OPTIONS", "/api/orders");
      assert.equal(bareOptions.status, 204);
      assert.equal(bareOptions.headers.get("vary"), "Origin");

      const ready = await reqJson<{ status: string; checks: Array<{ name: string; status: string }> }>(
        runtime,
        "GET",
        "/ready",
      );
      assert.equal(ready.status, 200);
      assert.equal(ready.data.status, "Healthy");
      assert.equal(ready.data.checks.length, 5);

      const arch = await reqJson<{
        service: string;
        modules: Array<{ schemaName: string }>;
        eventBus: { subscriptions: unknown[] };
      }>(runtime, "GET", "/api/system/architecture");
      assert.equal(arch.status, 200);
      assert.equal(arch.data.modules.length, 5);
      assert.ok(arch.data.eventBus.subscriptions.length >= 10);

      const personas = await reqJson<Array<{ email: string }>>(
        runtime,
        "GET",
        "/api/system/demo-personas",
      );
      assert.equal(personas.status, 200);
      assert.equal(personas.data.length, 4);

      const openapi = await reqJson<{ openapi: string; paths: Record<string, unknown> }>(
        runtime,
        "GET",
        "/openapi/v1.json",
      );
      assert.equal(openapi.status, 200);
      assert.equal(openapi.data.openapi, "3.1.0");
      assert.ok(Object.keys(openapi.data.paths).length >= 25);

      // Dead-letter replay authorization & 404 paths
      assert.equal(
        (await reqJson(runtime, "POST", `/api/system/event-bus/dead-letters/${newUuid()}/replay`))
          .status,
        401,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/system/event-bus/dead-letters/${newUuid()}/replay`, {
            token: buyerToken,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/system/event-bus/dead-letters/not-a-uuid/replay", {
            token: adminToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/system/event-bus/dead-letters/${newUuid()}/replay`, {
            token: adminToken,
          })
        ).status,
        404,
      );

      // Auth middleware edge cases: non-Bearer, invalid token, valid token for non-existent user
      assert.equal(
        (await reqJson(runtime, "GET", "/api/users/me", { headers: { Authorization: "Basic abc" } }))
          .status,
        401,
      );
      assert.equal(
        (await reqJson(runtime, "GET", "/api/users/me", { token: "invalid.jwt.token" })).status,
        401,
      );
      const orphanJwt = await new HmacJwtProvider({
        issuer: "modular-monolith-api",
        audience: "modular-monolith-web",
        secretKey: "modular-monolith-integration-test-hs512-jwt-signing-key-at-least-64-bytes-2026!",
        expirationInMinutes: 60,
      }).createToken(newUuid(), newUuid(), "ghost@example.com", ["Admin"]);
      assert.equal((await reqJson(runtime, "GET", "/api/users/me", { token: orphanJwt })).status, 401);

      // Verify zero public tables
      await verifyZeroPublicSchemaTables(runtime.pool);
    });

    it("Users module handles registration, login errors, profile update sync, role RBAC & cache eviction", async () => {
      // Validation & bad credentials on login
      assert.equal(
        (await reqJson(runtime, "POST", "/api/users/login", { rawBody: "" })).status,
        400,
      );
      assert.equal(
        (await reqJson(runtime, "POST", "/api/users/login", { body: { email: "bad", password: "" } }))
          .status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/users/login", {
            body: { email: "buyer@example.com", password: "WrongPassword!" },
          })
        ).status,
        400,
      );

      // Register validation error
      const regInvalid = await reqJson<{ errors: unknown[] }>(runtime, "POST", "/api/users/register", {
        body: { email: "not-email", password: "123", firstName: "", lastName: "" },
      });
      assert.equal(regInvalid.status, 400);
      assert.ok(regInvalid.data.errors.length >= 4);
      assert.equal(
        (await reqJson(runtime, "POST", "/api/users/register", { rawBody: "{" })).status,
        400,
      );

      // Register fresh user
      const uniqueEmail = `int-${newUuid().slice(-8)}@example.com`;
      const regOk = await reqJson<{ userId: string }>(runtime, "POST", "/api/users/register", {
        body: {
          email: uniqueEmail,
          password: "Demo!User123",
          firstName: "Grace",
          lastName: "Hopper",
        },
      });
      assert.equal(regOk.status, 201);
      const newUserId = regOk.data.userId;

      // Duplicate registration -> 409
      const regDup = await reqJson(runtime, "POST", "/api/users/register", {
        body: {
          email: uniqueEmail,
          password: "Demo!User123",
          firstName: "Grace",
          lastName: "Hopper",
        },
      });
      assert.equal(regDup.status, 409);

      await drainAsyncPipeline(runtime);

      const newUserAuth = await login(runtime, uniqueEmail, "Demo!User123");
      const userToken = newUserAuth.accessToken;

      // GET /api/users/me twice (second request hits 5-min permission cache)
      const me1 = await reqJson<{ id: string; firstName: string }>(runtime, "GET", "/api/users/me", {
        token: userToken,
      });
      assert.equal(me1.status, 200);
      assert.equal(me1.data.firstName, "Grace");
      assert.equal((await reqJson(runtime, "GET", "/api/users/me", { token: userToken })).status, 200);

      // PUT /api/users/me/profile (invalid body, validation error, valid update -> propagates to Orders)
      assert.equal(
        (await reqJson(runtime, "PUT", "/api/users/me/profile", { token: userToken, rawBody: "" }))
          .status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", "/api/users/me/profile", {
            token: userToken,
            body: { firstName: "", lastName: "Murray" },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", "/api/users/me/profile", {
            token: userToken,
            body: { firstName: "Admiral", lastName: "Hopper" },
          })
        ).status,
        204,
      );
      await drainAsyncPipeline(runtime);

      const me2 = await reqJson<{ firstName: string; lastName: string }>(
        runtime,
        "GET",
        "/api/users/me",
        { token: userToken },
      );
      assert.equal(me2.data.firstName, "Admiral");
      assert.equal(me2.data.lastName, "Hopper");

      // The profile-updated event carries the user's email, and Orders stores its name under the event's time.
      const profileEvents = await runtime.pool.query<{ content: { email: string; occurredOnUtc: string } }>(
        "SELECT content FROM orders.inbox_messages WHERE type = 'user-profile-updated' AND content->>'userId' = $1", [newUserId],
      );
      assert.equal(profileEvents.rows.length, 1);
      const profileEvent = profileEvents.rows[0]?.content;
      assert.equal(profileEvent?.email, uniqueEmail);
      const projected = await runtime.pool.query(
        "SELECT email, first_name, last_name, profile_updated_at_utc FROM orders.customers WHERE id = $1::uuid", [newUserId],
      );
      assert.deepEqual(projected.rows, [{
        email: uniqueEmail, first_name: "Admiral", last_name: "Hopper",
        profile_updated_at_utc: new Date(profileEvent?.occurredOnUtc ?? ""),
      }]);

      // GET /api/users: forbidden for Customer, allowed for Admin
      assert.equal((await reqJson(runtime, "GET", "/api/users", { token: userToken })).status, 403);
      const allUsers = await reqJson<{ items: Array<{ id: string }>; pageSize: number }>(runtime, "GET", "/api/users", {
        token: adminToken,
      });
      assert.equal(allUsers.status, 200);
      assert.equal(allUsers.data.pageSize, 25);
      assert.ok(allUsers.data.items.some((u) => u.id === newUserId));
      const userPage = await reqJson<{ items: unknown[]; hasNextPage: boolean }>(
        runtime, "GET", "/api/users?page=1&pageSize=2", { token: adminToken },
      );
      assert.equal(userPage.data.items.length, 2);
      assert.equal(userPage.data.hasNextPage, true);

      // PUT /api/users/:id/role error paths & promotion with cache eviction
      assert.equal(
        (
          await reqJson(runtime, "PUT", "/api/users/not-a-uuid/role", {
            token: adminToken,
            body: { roleName: "Admin" },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/users/${newUserId}/role`, {
            token: adminToken,
            rawBody: "",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/users/${newUserId}/role`, {
            token: adminToken,
            body: { roleName: "" },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/users/${newUserId}/role`, {
            token: adminToken,
            body: { roleName: "SuperHero" },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/users/${newUuid()}/role`, {
            token: adminToken,
            body: { roleName: "Admin" },
          })
        ).status,
        404,
      );

      // Before promotion, user cannot list all users; after promotion to Admin, cache is evicted and same token works!
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/users/${newUserId}/role`, {
            token: adminToken,
            body: { roleName: "Admin" },
          })
        ).status,
        204,
      );
      assert.equal((await reqJson(runtime, "GET", "/api/users", { token: userToken })).status, 200);
    });

    it("a profile update reads the clock for its event under the user's row lock", async () => {
      const registration = await reqJson<{ userId: string }>(runtime, "POST", "/api/users/register", {
        body: { email: `lock-${newUuid().slice(-12)}@example.com`, password: "Demo!User123", firstName: "Grace", lastName: "Hopper" },
      });
      assert.equal(registration.status, 201);
      const userId = registration.data.userId;
      await drainAsyncPipeline(runtime);

      let rowLockHeld = true;
      const clockReadsUnderForeignLock: boolean[] = [];
      const updateProfile = new UpdateUserProfileCommandHandler({
        db: new UsersDb(runtime.pool, new OutboxWakeupSignal()),
        clock: () => {
          clockReadsUnderForeignLock.push(rowLockHeld);
          return new Date();
        },
      });

      // Another transaction holds the row, as a concurrent update of the same user would.
      const holder = await runtime.pool.connect();
      let pending: Promise<unknown> | undefined;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM users.users WHERE id = $1::uuid FOR UPDATE", [userId]);
        pending = updateProfile.handle({ userId, firstName: "Admiral", lastName: "Hopper" });

        const deadline = Date.now() + 10_000;
        for (;;) {
          const waiting = await runtime.pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%users.users%' AND pid <> pg_backend_pid()",
          );
          if (waiting.rows.length > 0) {
            break;
          }
          assert.ok(Date.now() < deadline, "Expected the profile update to wait for the user's row lock");
        }
        assert.deepEqual(clockReadsUnderForeignLock, [], "The clock was read before the row lock was taken");
        rowLockHeld = false;
        await holder.query("COMMIT");
        const result = (await pending) as { isSuccess: boolean };
        assert.equal(result.isSuccess, true);
        assert.deepEqual(clockReadsUnderForeignLock, [false]);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await pending?.catch(() => undefined);
      }
      await drainAsyncPipeline(runtime);
      const projected = await runtime.pool.query<{ first_name: string }>(
        "SELECT first_name FROM orders.customers WHERE id = $1::uuid", [userId],
      );
      assert.deepEqual(projected.rows, [{ first_name: "Admiral" }]);
    });

    it("a profile update and a role change of one user never overwrite each other's columns", async () => {
      const registration = await reqJson<{ userId: string }>(runtime, "POST", "/api/users/register", {
        body: { email: `roles-${newUuid().slice(-12)}@example.com`, password: "Demo!User123", firstName: "Ada", lastName: "Lovelace" },
      });
      assert.equal(registration.status, 201);
      const userId = registration.data.userId;
      const usersDb = new UsersDb(runtime.pool, new OutboxWakeupSignal());
      const readUser = async (): Promise<{ first_name: string; roles: string[] }> => {
        const res = await runtime.pool.query<{ first_name: string; roles: string[] }>(
          `SELECT u.first_name, array_agg(ur.role_name ORDER BY ur.role_name) AS roles
           FROM users.users u JOIN users.user_roles ur ON ur.user_id = u.id
           WHERE u.id = $1::uuid GROUP BY u.first_name`,
          [userId],
        );
        return res.rows[0]!;
      };

      // A role change commits while the profile update waits for the row: the update keeps the new role.
      const profileUpdate = new UpdateUserProfileCommandHandler({ db: usersDb, clock: () => new Date() });
      await holdRowWhile(runtime.pool, userId, "users.users", () => profileUpdate.handle({ userId, firstName: "Countess", lastName: "Lovelace" }), async (holder) => {
        await holder.query("DELETE FROM users.user_roles WHERE user_id = $1::uuid", [userId]);
        await holder.query("INSERT INTO users.user_roles (user_id, role_name) VALUES ($1, 'Admin')", [userId]);
      });
      assert.deepEqual(await readUser(), { first_name: "Countess", roles: ["Admin"] });

      // A profile update commits while the role change waits for the row: the role change keeps the new name.
      const roleChange = new ChangeUserRoleCommandHandler({ db: usersDb, cacheService: new InMemoryCacheService() });
      await holdRowWhile(runtime.pool, userId, "users.users", () => roleChange.handle({ userId, roleName: "Customer" }), async (holder) => {
        await holder.query("UPDATE users.users SET first_name = 'Augusta' WHERE id = $1::uuid", [userId]);
      });
      assert.deepEqual(await readUser(), { first_name: "Augusta", roles: ["Customer"] });
    });

    it("a catalog command waits for the product row, so a concurrent discontinue is never reverted", async () => {
      const category = await reqJson<{ categoryId: string }>(runtime, "POST", "/api/catalog/categories", {
        token: catalogToken,
        body: { slug: `locks-${newUuid().slice(-8)}`, name: "Locks" },
      });
      const created = await reqJson<{ productId: string }>(runtime, "POST", "/api/catalog/products", {
        token: catalogToken,
        body: {
          categoryId: category.data.categoryId, sku: `LCK-${newUuid().slice(-12).toUpperCase()}`,
          name: "Lock", unitPrice: 10, currency: "USD", weightGrams: 100, publishImmediately: true,
        },
      });
      assert.equal(created.status, 201);
      const productId = created.data.productId;

      const priceUpdate = await holdRowWhile(
        runtime.pool,
        productId,
        "catalog.products",
        () => reqJson(runtime, "PUT", `/api/catalog/products/${productId}/price`, { token: catalogToken, body: { unitPrice: 12 } }),
        async (holder) => {
          await holder.query("UPDATE catalog.products SET status = 'Discontinued' WHERE id = $1::uuid", [productId]);
        },
      );
      assert.equal(priceUpdate.status, 400);
      assert.equal((priceUpdate.data as { title: string }).title, "Catalog.ProductDiscontinued");
      const stored = await runtime.pool.query<{ status: string; unit_price: string }>(
        "SELECT status, unit_price FROM catalog.products WHERE id = $1::uuid", [productId],
      );
      assert.deepEqual(stored.rows, [{ status: "Discontinued", unit_price: "10.00" }]);
      await drainAsyncPipeline(runtime);
    });

    it("a unique index race on email, SKU or slug answers 409, not 500", async () => {
      const email = `race-${newUuid().slice(-12)}@example.com`;
      const slug = `race-${newUuid().slice(-8)}`;
      const sku = `RACE-${newUuid().slice(-12).toUpperCase()}`;
      const category = await reqJson<{ categoryId: string }>(runtime, "POST", "/api/catalog/categories", {
        token: catalogToken,
        body: { slug: `race-cat-${newUuid().slice(-8)}`, name: "Race" },
      });

      // Each competing row is inserted, but not committed, by another transaction: the request's existence check
      // misses it, its insert waits on the unique index, and fails once the other transaction commits.
      const cases: Array<{ table: string; insert: [string, unknown[]]; send: () => Promise<{ status: number; data: unknown }>; title: string }> = [
        {
          table: "users.users",
          insert: [
            "INSERT INTO users.users (id, email, first_name, last_name, identity_id, is_active, created_at_utc) VALUES ($1, $2, 'R', 'R', $3, true, now())",
            [newUuid(), email, newUuid()],
          ],
          send: () => reqJson(runtime, "POST", "/api/users/register", { body: { email, password: "Demo!User123", firstName: "R", lastName: "R" } }),
          title: "Users.EmailAlreadyInUse",
        },
        {
          table: "catalog.categories",
          insert: ["INSERT INTO catalog.categories (id, slug, name, description, created_at_utc) VALUES ($1, $2, 'R', '', now())", [newUuid(), slug]],
          send: () => reqJson(runtime, "POST", "/api/catalog/categories", { token: catalogToken, body: { slug, name: "Race" } }),
          title: "Catalog.CategorySlugExists",
        },
        {
          table: "catalog.products",
          insert: [
            `INSERT INTO catalog.products (id, category_id, sku, name, description, unit_price, currency, weight_grams, status, created_at_utc, updated_at_utc)
             VALUES ($1, $2, $3, 'R', '', 1, 'USD', 1, 'Draft', now(), now())`,
            [newUuid(), category.data.categoryId, sku],
          ],
          send: () => reqJson(runtime, "POST", "/api/catalog/products", {
            token: catalogToken,
            body: { categoryId: category.data.categoryId, sku, name: "Race", unitPrice: 1, currency: "USD", weightGrams: 1, publishImmediately: false },
          }),
          title: "Catalog.DuplicateSku",
        },
      ];

      for (const c of cases) {
        const holder = await runtime.pool.connect();
        let pending: Promise<{ status: number; data: unknown }> | undefined;
        try {
          await holder.query("BEGIN");
          await holder.query(c.insert[0], c.insert[1]);
          pending = c.send();
          await waitForLockWait(runtime.pool, c.table);
          await holder.query("COMMIT");
          const res = await pending;
          assert.equal(res.status, 409, `${c.table}: ${JSON.stringify(res.data)}`);
          assert.equal((res.data as { title: string }).title, c.title);
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
          await pending?.catch(() => undefined);
        }
      }
    });

    it("an anonymous login refuses an oversized body with 413 and a long email with 400 at once", async () => {
      const oversized = await reqJson<{ status: number; title: string }>(runtime, "POST", "/api/users/login", {
        rawBody: JSON.stringify({ email: "a".repeat(1024 * 1024), password: "x" }),
      });
      assert.equal(oversized.status, 413);
      assert.equal(oversized.headers.get("content-type"), "application/problem+json; charset=utf-8");
      assert.equal(oversized.data.title, "Request.TooLarge");

      const started = performance.now();
      const longEmail = await reqJson<{ errors: Array<{ code: string }> }>(runtime, "POST", "/api/users/login", {
        body: { email: `${"a@".repeat(150_000)}a`, password: "x" },
      });
      assert.equal(longEmail.status, 400);
      assert.deepEqual(longEmail.data.errors.map((e) => e.code), ["Email.InvalidFormat"]);
      assert.ok(performance.now() - started < 1_000, "A long email must be rejected without a slow scan");
    });

    it("Catalog & Inventory modules cover categories, product lifecycle, pricing, stock, restock, adjust, low-stock & movements", async () => {
      // Categories list & create + duplicate + validation + RBAC
      const catsBefore = await reqJson<Array<{ id: string; slug: string }>>(
        runtime,
        "GET",
        "/api/catalog/categories",
      );
      assert.equal(catsBefore.status, 200);
      assert.ok(catsBefore.data.length >= 3);

      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/categories", {
            token: buyerToken,
            body: { slug: "denied", name: "Denied", description: "" },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/categories", {
            token: catalogToken,
            rawBody: "",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/categories", {
            token: catalogToken,
            body: { slug: "bad slug!", name: "", description: "x".repeat(501) },
          })
        ).status,
        400,
      );

      const catSlug = `quantum-${newUuid().slice(-6)}`;
      const catCreate = await reqJson<{ categoryId: string }>(
        runtime,
        "POST",
        "/api/catalog/categories",
        {
          token: catalogToken,
          body: { slug: catSlug, name: "Quantum Modules", description: "Cryo compute" },
        },
      );
      assert.equal(catCreate.status, 201);
      const categoryId = catCreate.data.categoryId;

      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/categories", {
            token: catalogToken,
            body: { slug: catSlug, name: "Duplicate", description: "" },
          })
        ).status,
        409,
      );

      // Product validation & error paths
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/products", {
            token: catalogToken,
            rawBody: "",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/products", {
            token: catalogToken,
            body: {
              categoryId: "bad",
              sku: "bad sku",
              name: "",
              description: "x".repeat(2001),
              unitPrice: -5,
              currency: "US",
              weightGrams: 0,
            },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/products", {
            token: catalogToken,
            body: {
              categoryId: newUuid(),
              sku: "MISS-CAT-1",
              name: "Missing Cat",
              description: "",
              unitPrice: 100,
              currency: "USD",
              weightGrams: 500,
              publishImmediately: false,
            },
          })
        ).status,
        404,
      );

      // Create Draft product
      const sku = `QTM-${newUuid().slice(-6).toUpperCase()}`;
      const prodCreate = await reqJson<{ productId: string }>(
        runtime,
        "POST",
        "/api/catalog/products",
        {
          token: catalogToken,
          body: {
            categoryId,
            sku,
            name: "Quantum Controller v1",
            description: "Initial draft",
            unitPrice: 1200,
            currency: "USD",
            weightGrams: 2500,
            publishImmediately: false,
          },
        },
      );
      assert.equal(prodCreate.status, 201);
      const productId = prodCreate.data.productId;

      // Duplicate SKU -> 409
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/products", {
            token: catalogToken,
            body: {
              categoryId,
              sku,
              name: "Dup",
              description: "",
              unitPrice: 100,
              currency: "USD",
              weightGrams: 500,
              publishImmediately: false,
            },
          })
        ).status,
        409,
      );

      // Search products with filters & invalid categoryId
      const searchRes = await reqJson<{ items: Array<{ id: string }>; totalCount: number }>(
        runtime,
        "GET",
        `/api/catalog/products?search=${sku}&categoryId=${categoryId}&status=Draft&page=1&pageSize=10`,
      );
      assert.equal(searchRes.status, 200);
      assert.equal(searchRes.data.totalCount, 1);

      assert.equal(
        (await reqJson(runtime, "GET", "/api/catalog/products?categoryId=invalid")).status,
        400,
      );
      assert.equal((await reqJson(runtime, "GET", "/api/catalog/products/bad-uuid")).status, 404);
      assert.equal((await reqJson(runtime, "GET", `/api/catalog/products/${newUuid()}`)).status, 404);

      const getProd = await reqJson<{ status: string }>(
        runtime,
        "GET",
        `/api/catalog/products/${productId}`,
      );
      assert.equal(getProd.status, 200);
      assert.equal(getProd.data.status, "Draft");

      // Update details & price & error paths
      assert.equal(
        (
          await reqJson(runtime, "PUT", "/api/catalog/products/bad-uuid", {
            token: catalogToken,
            body: { name: "X", description: "Y", weightGrams: 10 },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/catalog/products/${productId}`, {
            token: catalogToken,
            rawBody: "",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/catalog/products/${productId}`, {
            token: catalogToken,
            body: { name: "", description: "x".repeat(2001), weightGrams: 0 },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/catalog/products/${newUuid()}`, {
            token: catalogToken,
            body: { name: "Ghost", description: "Ghost", weightGrams: 100 },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/catalog/products/${productId}`, {
            token: catalogToken,
            body: { name: "Quantum Controller v2", description: "Refined", weightGrams: 2600 },
          })
        ).status,
        204,
      );

      // Publish product -> drains ProductPublishedIntegrationEvent -> provisions Inventory stock item
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/products/bad-uuid/publish", {
            token: catalogToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/catalog/products/${newUuid()}/publish`, {
            token: catalogToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/catalog/products/${productId}/publish`, {
            token: catalogToken,
          })
        ).status,
        204,
      );
      // Double publish -> 409
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/catalog/products/${productId}/publish`, {
            token: catalogToken,
          })
        ).status,
        409,
      );

      // Update price on Active product -> triggers ProductPriceUpdatedDomainEvent
      assert.equal(
        (
          await reqJson(runtime, "PUT", "/api/catalog/products/bad-uuid/price", {
            token: catalogToken,
            body: { unitPrice: 10 },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/catalog/products/${productId}/price`, {
            token: catalogToken,
            rawBody: "",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/catalog/products/${productId}/price`, {
            token: catalogToken,
            body: { unitPrice: 0 },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/catalog/products/${newUuid()}/price`, {
            token: catalogToken,
            body: { unitPrice: 1300 },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/catalog/products/${productId}/price`, {
            token: catalogToken,
            body: { unitPrice: 1350 },
          })
        ).status,
        204,
      );

      await drainAsyncPipeline(runtime);

      // Inventory stock checks: a published product starts empty until the warehouse counts it in.
      const provisioned = await reqJson<{ quantityOnHand: number; reorderThreshold: number }>(
        runtime,
        "GET",
        `/api/inventory/stock/${productId}`,
      );
      assert.equal(provisioned.data.quantityOnHand, 0);
      assert.equal(provisioned.data.reorderThreshold, 0);
      await stockProduct(runtime, warehouseToken, productId, 10, 3);

      const allStock = await reqJson<{ items: Array<{ productId: string }>; totalCount: number }>(
        runtime,
        "GET",
        "/api/inventory/stock?pageSize=100",
      );
      assert.equal(allStock.status, 200);
      assert.ok(allStock.data.items.some((s) => s.productId === productId));

      const lowStock = await reqJson<{ items: Array<{ isLowStock: boolean }> }>(
        runtime,
        "GET",
        "/api/inventory/stock?lowStockOnly=true",
      );
      assert.equal(lowStock.status, 200);
      assert.ok(lowStock.data.items.every((s) => s.isLowStock));

      assert.equal((await reqJson(runtime, "GET", "/api/inventory/stock/bad-uuid")).status, 404);
      assert.equal((await reqJson(runtime, "GET", `/api/inventory/stock/${newUuid()}`)).status, 404);

      const stockBefore = await reqJson<{ quantityOnHand: number; availableQuantity: number }>(
        runtime,
        "GET",
        `/api/inventory/stock/${productId}`,
      );
      assert.equal(stockBefore.status, 200);
      assert.equal(stockBefore.data.quantityOnHand, 10);

      // Restock error paths & valid restock
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/inventory/stock/bad-uuid/restock", {
            token: warehouseToken,
            body: { quantity: 5, reference: "PO-1" },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/inventory/stock/${productId}/restock`, {
            token: warehouseToken,
            rawBody: "",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/inventory/stock/${productId}/restock`, {
            token: warehouseToken,
            body: { quantity: 0, reference: "x".repeat(251) },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/inventory/stock/${newUuid()}/restock`, {
            token: warehouseToken,
            body: { quantity: 5, reference: "PO-Missing" },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/inventory/stock/${productId}/restock`, {
            token: warehouseToken,
            body: { quantity: 5, reference: "PO-2026-01" },
          })
        ).status,
        204,
      );

      // Adjust stock error paths & adjust down triggering LowStockDetectedDomainEvent
      assert.equal(
        (
          await reqJson(runtime, "PUT", "/api/inventory/stock/bad-uuid/adjust", {
            token: warehouseToken,
            body: { quantityDelta: -1, reason: "test" },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/inventory/stock/${productId}/adjust`, {
            token: warehouseToken,
            rawBody: "",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/inventory/stock/${productId}/adjust`, {
            token: warehouseToken,
            body: { quantityDelta: 1.5, reason: "" },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/inventory/stock/${newUuid()}/adjust`, {
            token: warehouseToken,
            body: { quantityDelta: -1, reason: "missing" },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/inventory/stock/${productId}/adjust`, {
            token: warehouseToken,
            body: { quantityDelta: -99, reason: "Too low" },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "PUT", `/api/inventory/stock/${productId}/adjust`, {
            token: warehouseToken,
            body: { quantityDelta: -13, reorderThreshold: 4, reason: "Audit shrinkage" },
          })
        ).status,
        204,
      );
      await drainAsyncPipeline(runtime);

      // Movements ledger
      assert.equal(
        (
          await reqJson(runtime, "GET", "/api/inventory/movements?productId=bad-uuid", {
            token: warehouseToken,
          })
        ).status,
        400,
      );
      const movements = await reqJson<Array<{ movementType: string }>>(
        runtime,
        "GET",
        `/api/inventory/movements?productId=${productId}&limit=20`,
        { token: warehouseToken },
      );
      assert.equal(movements.status, 200);
      // Only the demo catalog gets an opening-stock movement; this product was counted in by an adjustment.
      assert.ok(!movements.data.some((m) => m.movementType === "InitialStock"));
      assert.ok(movements.data.some((m) => m.movementType === "Restock"));
      assert.ok(movements.data.some((m) => m.movementType === "Adjustment"));

      // Discontinue product -> drains ProductDiscontinuedIntegrationEvent -> Inventory marks discontinued -> restock forbidden
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/catalog/products/bad-uuid/discontinue", {
            token: catalogToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/catalog/products/${newUuid()}/discontinue`, {
            token: catalogToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/catalog/products/${productId}/discontinue`, {
            token: catalogToken,
          })
        ).status,
        204,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/catalog/products/${productId}/discontinue`, {
            token: catalogToken,
          })
        ).status,
        400,
      );
      await drainAsyncPipeline(runtime);

      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/inventory/stock/${productId}/restock`, {
            token: warehouseToken,
            body: { quantity: 5, reference: "Should fail" },
          })
        ).status,
        400,
      );
    });

    it("Orders & Shipments sagas: happy path to delivery, stock rejection, cancellation, and concurrent FOR UPDATE contention", async () => {
      // Create fresh category & two active products (USD + EUR) to test full sagas + mixed currency rejection
      const catRes = await reqJson<{ categoryId: string }>(
        runtime,
        "POST",
        "/api/catalog/categories",
        {
          token: catalogToken,
          body: {
            slug: `fulfillment-${newUuid().slice(-6)}`,
            name: "Fulfillment Test",
            description: "Saga test products",
          },
        },
      );
      assert.equal(catRes.status, 201);
      const categoryId = catRes.data.categoryId;

      const usdProdRes = await reqJson<{ productId: string }>(
        runtime,
        "POST",
        "/api/catalog/products",
        {
          token: catalogToken,
          body: {
            categoryId,
            sku: `SAGA-USD-${newUuid().slice(-5).toUpperCase()}`,
            name: "Saga Blade USD",
            description: "Active USD product",
            unitPrice: 500,
            currency: "USD",
            weightGrams: 1200,
            publishImmediately: true,
          },
        },
      );
      assert.equal(usdProdRes.status, 201);
      const usdProductId = usdProdRes.data.productId;

      const eurProdRes = await reqJson<{ productId: string }>(
        runtime,
        "POST",
        "/api/catalog/products",
        {
          token: catalogToken,
          body: {
            categoryId,
            sku: `SAGA-EUR-${newUuid().slice(-5).toUpperCase()}`,
            name: "Saga Blade EUR",
            description: "Active EUR product",
            unitPrice: 400,
            currency: "EUR",
            weightGrams: 1200,
            publishImmediately: true,
          },
        },
      );
      assert.equal(eurProdRes.status, 201);
      const eurProductId = eurProdRes.data.productId;

      await drainAsyncPipeline(runtime);
      await stockProduct(runtime, warehouseToken, usdProductId, 20, 2);
      await stockProduct(runtime, warehouseToken, eurProductId, 10, 2);

      // Validation & domain errors on POST /api/orders
      assert.equal(
        (await reqJson(runtime, "POST", "/api/orders", { token: buyerToken, rawBody: "" })).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/orders", {
            token: buyerToken,
            body: {
              shippingStreet: "",
              shippingCity: "",
              shippingCountry: "",
              shippingPostalCode: "",
              items: [],
            },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/orders", {
            token: buyerToken,
            body: {
              shippingStreet: "1 Main",
              shippingCity: "SF",
              shippingCountry: "USA",
              shippingPostalCode: "94105",
              items: [{ productId: "bad", quantity: 0 }],
            },
          })
        ).status,
        400,
      );
      // Unavailable product
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/orders", {
            token: buyerToken,
            body: {
              shippingStreet: "1 Main",
              shippingCity: "SF",
              shippingCountry: "USA",
              shippingPostalCode: "94105",
              items: [{ productId: newUuid(), quantity: 1 }],
            },
          })
        ).status,
        400,
      );
      // Mixed currencies
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/orders", {
            token: buyerToken,
            body: {
              shippingStreet: "1 Main",
              shippingCity: "SF",
              shippingCountry: "USA",
              shippingPostalCode: "94105",
              items: [
                { productId: usdProductId, quantity: 1 },
                { productId: eurProductId, quantity: 1 },
              ],
            },
          })
        ).status,
        400,
      );

      // 1) HAPPY PATH SAGA: Place order with duplicate lines (consolidation) -> Reserve -> Shipment -> Pick -> Pack -> Dispatch -> Deliver
      const happyOrderRes = await reqJson<{ orderId: string }>(runtime, "POST", "/api/orders", {
        token: buyerToken,
        body: {
          recipientName: "  Liam Receiving Dock  ",
          shippingStreet: "100 Market St",
          shippingCity: "San Francisco",
          shippingCountry: "USA",
          shippingPostalCode: "94105",
          items: [
            { productId: usdProductId, quantity: 2 },
            { productId: usdProductId, quantity: 1 },
          ],
        },
      });
      assert.equal(happyOrderRes.status, 201);
      const happyOrderId = happyOrderRes.data.orderId;

      await drainAsyncPipeline(runtime);

      const confirmedOrder = await reqJson<{
        id: string;
        customerName: string;
        status: string;
        totalAmount: number;
        items: Array<{ quantity: number }>;
      }>(runtime, "GET", `/api/orders/${happyOrderId}`, { token: buyerToken });
      assert.equal(confirmedOrder.status, 200);
      assert.equal(confirmedOrder.data.status, "Confirmed");
      assert.equal(confirmedOrder.data.totalAmount, 1500);
      assert.equal(confirmedOrder.data.items[0]?.quantity, 3);
      assert.notEqual(confirmedOrder.data.customerName, "Liam Receiving Dock");

      // List orders (buyer mineOnly + admin all + empty status filter) & overview
      const myOrders = await reqJson<{ items: Array<{ id: string }> }>(
        runtime,
        "GET",
        "/api/orders?mineOnly=true&status=Confirmed&page=1&pageSize=10",
        { token: buyerToken },
      );
      assert.equal(myOrders.status, 200);
      assert.ok(myOrders.data.items.some((o) => o.id === happyOrderId));

      const adminOrders = await reqJson<{ items: Array<{ id: string }> }>(
        runtime,
        "GET",
        "/api/orders?status=NoSuchStatus",
        { token: adminToken },
      );
      assert.equal(adminOrders.status, 200);
      assert.equal(adminOrders.data.items.length, 0);

      const overview = await reqJson<{ totalOrders: number; confirmedRevenue: number }>(
        runtime,
        "GET",
        "/api/orders/overview",
        { token: adminToken },
      );
      assert.equal(overview.status, 200);
      assert.ok(overview.data.totalOrders >= 1);
      assert.ok(overview.data.confirmedRevenue >= 1500);

      // Find shipment created by OrderStockReservedIntegrationEvent
      const shipmentsList = await reqJson<{ items: Array<{ id: string; orderId: string; status: string }> }>(
        runtime,
        "GET",
        "/api/shipments?status=Pending&pageSize=100",
        { token: warehouseToken },
      );
      assert.equal(shipmentsList.status, 200);
      const shipment = shipmentsList.data.items.find((s) => s.orderId === happyOrderId);
      assert.ok(shipment, "Expected Pending shipment to be created automatically for Confirmed order");

      const otherEmail = "other-" + newUuid() + "@example.test";
      const password = "Demo!SeparateCustomer123";
      const registered = await reqJson(runtime, "POST", "/api/users/register", {
        body: { email: otherEmail, password, firstName: "Another", lastName: "Buyer" },
      });
      assert.equal(registered.status, 201);
      const other = { token: (await login(runtime, otherEmail, password)).accessToken };
      assert.equal((await reqJson(runtime, "GET", "/api/orders/" + happyOrderId, other)).status, 404);
      assert.equal((await reqJson(runtime, "POST", "/api/orders/" + happyOrderId + "/cancel", other)).status, 404);
      const privateOverview = await reqJson<{ totalOrders: number; confirmedRevenue: number }>(
        runtime, "GET", "/api/orders/overview", other,
      );
      assert.equal(privateOverview.data.totalOrders, 0);
      assert.equal(privateOverview.data.confirmedRevenue, 0);
      assert.deepEqual((await reqJson<{ items: unknown[] }>(runtime, "GET", "/api/shipments", other)).data.items, []);
      assert.equal((await reqJson(runtime, "GET", "/api/shipments/" + shipment.id, other)).status, 404);
      assert.equal((await reqJson(runtime, "GET", "/api/shipments/" + shipment.id, { token: buyerToken })).status, 200);

      const shipmentDetail = await reqJson<{ id: string; recipientName: string; items: unknown[] }>(
        runtime,
        "GET",
        `/api/shipments/${shipment.id}`,
        { token: warehouseToken },
      );
      assert.equal(shipmentDetail.status, 200);
      assert.equal(shipmentDetail.data.items.length, 1);
      assert.equal(shipmentDetail.data.recipientName, "Liam Receiving Dock");

      // Shipment error paths (invalid UUIDs, not found, invalid transitions, invalid dispatch body)
      assert.equal(
        (await reqJson(runtime, "GET", "/api/shipments/bad-uuid", { token: warehouseToken })).status,
        404,
      );
      assert.equal(
        (await reqJson(runtime, "GET", `/api/shipments/${newUuid()}`, { token: warehouseToken }))
          .status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/shipments/bad-uuid/start-picking", {
            token: warehouseToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${newUuid()}/start-picking`, {
            token: warehouseToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/shipments/bad-uuid/pack", {
            token: warehouseToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${newUuid()}/pack`, {
            token: warehouseToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/shipments/bad-uuid/dispatch", {
            token: warehouseToken,
            body: { carrier: "DHL" },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/dispatch`, {
            token: warehouseToken,
            rawBody: "",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/dispatch`, {
            token: warehouseToken,
            body: { carrier: "", trackingCode: "x".repeat(81) },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${newUuid()}/dispatch`, {
            token: warehouseToken,
            body: { carrier: "DHL" },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", "/api/shipments/bad-uuid/deliver", {
            token: warehouseToken,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${newUuid()}/deliver`, {
            token: warehouseToken,
          })
        ).status,
        404,
      );
      // Deliver before dispatch -> 409
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/deliver`, {
            token: warehouseToken,
          })
        ).status,
        409,
      );

      // Progress shipment: start-picking -> pack -> dispatch -> deliver
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/start-picking`, {
            token: warehouseToken,
          })
        ).status,
        204,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/start-picking`, {
            token: warehouseToken,
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/pack`, {
            token: warehouseToken,
          })
        ).status,
        204,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/pack`, {
            token: warehouseToken,
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/dispatch`, {
            token: warehouseToken,
            body: { carrier: "FedEx Priority", trackingCode: "FDX-99001" },
          })
        ).status,
        204,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/dispatch`, {
            token: warehouseToken,
            body: { carrier: "FedEx Priority" },
          })
        ).status,
        409,
      );

      await drainAsyncPipeline(runtime);

      const shippedOrder = await reqJson<{ status: string; carrier: string; trackingCode: string }>(
        runtime,
        "GET",
        `/api/orders/${happyOrderId}`,
        { token: buyerToken },
      );
      assert.equal(shippedOrder.data.status, "Shipped");
      assert.equal(shippedOrder.data.carrier, "FedEx Priority");
      assert.equal(shippedOrder.data.trackingCode, "FDX-99001");

      // Inventory committed dispatched stock: 20 - 3 = 17 on hand, 0 reserved
      const stockAfterDispatch = await reqJson<{ quantityOnHand: number; quantityReserved: number }>(
        runtime,
        "GET",
        `/api/inventory/stock/${usdProductId}`,
      );
      assert.equal(stockAfterDispatch.data.quantityOnHand, 17);
      assert.equal(stockAfterDispatch.data.quantityReserved, 0);

      // Cannot cancel shipped order -> 409
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/orders/${happyOrderId}/cancel`, {
            token: buyerToken,
            body: { reason: "Too late" },
          })
        ).status,
        409,
      );

      // Confirm delivery -> Orders transitions to Delivered
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/shipments/${shipment.id}/deliver`, {
            token: warehouseToken,
          })
        ).status,
        204,
      );
      await drainAsyncPipeline(runtime);

      const deliveredOrder = await reqJson<{ status: string }>(
        runtime,
        "GET",
        `/api/orders/${happyOrderId}`,
        { token: buyerToken },
      );
      assert.equal(deliveredOrder.data.status, "Delivered");

      // 2) STOCK SHORTAGE COMPENSATION SAGA
      const shortageOrderRes = await reqJson<{ orderId: string }>(runtime, "POST", "/api/orders", {
        token: buyerToken,
        body: {
          shippingStreet: "100 Market St",
          shippingCity: "San Francisco",
          shippingCountry: "USA",
          shippingPostalCode: "94105",
          items: [{ productId: usdProductId, quantity: 999 }],
        },
      });
      assert.equal(shortageOrderRes.status, 201);
      await drainAsyncPipeline(runtime);

      const rejectedOrder = await reqJson<{ status: string; rejectionReason: string | null }>(
        runtime,
        "GET",
        `/api/orders/${shortageOrderRes.data.orderId}`,
        { token: buyerToken },
      );
      assert.equal(rejectedOrder.data.status, "StockRejected");
      assert.match(rejectedOrder.data.rejectionReason ?? "", /requested 999/);

      // 3) ORDER CANCELLATION SAGA (releases reserved stock + cancels shipment)
      const cancelOrderRes = await reqJson<{ orderId: string }>(runtime, "POST", "/api/orders", {
        token: buyerToken,
        body: {
          shippingStreet: "100 Market St",
          shippingCity: "San Francisco",
          shippingCountry: "USA",
          shippingPostalCode: "94105",
          items: [{ productId: usdProductId, quantity: 4 }],
        },
      });
      assert.equal(cancelOrderRes.status, 201);
      const cancelOrderId = cancelOrderRes.data.orderId;
      await drainAsyncPipeline(runtime);

      // Cancel error paths first
      assert.equal(
        (await reqJson(runtime, "GET", "/api/orders/bad-uuid", { token: buyerToken })).status,
        404,
      );
      assert.equal(
        (await reqJson(runtime, "GET", `/api/orders/${newUuid()}`, { token: buyerToken })).status,
        404,
      );
      assert.equal(
        (await reqJson(runtime, "POST", "/api/orders/bad-uuid/cancel", { token: buyerToken })).status,
        404,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/orders/${newUuid()}/cancel`, {
            token: buyerToken,
            rawBody: "{",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(runtime, "POST", `/api/orders/${newUuid()}/cancel`, {
            token: buyerToken,
            body: { reason: "x".repeat(501) },
          })
        ).status,
        400,
      );
      assert.equal(
        (await reqJson(runtime, "POST", `/api/orders/${newUuid()}/cancel`, { token: buyerToken }))
          .status,
        404,
      );

      // Cancel with empty body (allowEmpty=true)
      assert.equal(
        (await reqJson(runtime, "POST", `/api/orders/${cancelOrderId}/cancel`, { token: buyerToken }))
          .status,
        204,
      );
      await drainAsyncPipeline(runtime);

      const cancelledOrder = await reqJson<{ status: string }>(
        runtime,
        "GET",
        `/api/orders/${cancelOrderId}`,
        { token: buyerToken },
      );
      assert.equal(cancelledOrder.data.status, "Cancelled");

      const stockAfterCancel = await reqJson<{ quantityReserved: number }>(
        runtime,
        "GET",
        `/api/inventory/stock/${usdProductId}`,
      );
      assert.equal(stockAfterCancel.data.quantityReserved, 0);

      const cancelledShipments = await reqJson<{ items: Array<{ orderId: string; status: string }> }>(
        runtime,
        "GET",
        "/api/shipments?status=Cancelled&pageSize=100",
        { token: warehouseToken },
      );
      assert.ok(cancelledShipments.data.items.some((s) => s.orderId === cancelOrderId));

      // 4) CONCURRENT ORDER RESERVATION (FOR UPDATE row lock prevents overselling)
      const scarceProdRes = await reqJson<{ productId: string }>(
        runtime,
        "POST",
        "/api/catalog/products",
        {
          token: catalogToken,
          body: {
            categoryId,
            sku: `SCARCE-${newUuid().slice(-5).toUpperCase()}`,
            name: "Scarce Accelerator",
            description: "Only 5 in stock",
            unitPrice: 999,
            currency: "USD",
            weightGrams: 800,
            publishImmediately: true,
          },
        },
      );
      assert.equal(scarceProdRes.status, 201);
      const scarceProductId = scarceProdRes.data.productId;
      await drainAsyncPipeline(runtime);
      await stockProduct(runtime, warehouseToken, scarceProductId, 5, 1);

      const concurrentCreates = await Promise.all(
        [1, 2, 3].map(() =>
          reqJson<{ orderId: string }>(runtime, "POST", "/api/orders", {
            token: buyerToken,
            body: {
              shippingStreet: "500 Contention Way",
              shippingCity: "Austin",
              shippingCountry: "USA",
              shippingPostalCode: "78701",
              items: [{ productId: scarceProductId, quantity: 3 }],
            },
          }),
        ),
      );
      for (const r of concurrentCreates) {
        assert.equal(r.status, 201);
      }

      await drainAsyncPipeline(runtime);

      const statuses = await Promise.all(
        concurrentCreates.map(async (r) => {
          const detail = await reqJson<{ status: string }>(
            runtime,
            "GET",
            `/api/orders/${r.data.orderId}`,
            { token: buyerToken },
          );
          return detail.data.status;
        }),
      );
      assert.equal(statuses.filter((s) => s === "Confirmed").length, 1);
      assert.equal(statuses.filter((s) => s === "StockRejected").length, 2);

      const scarceStock = await reqJson<{ quantityReserved: number; availableQuantity: number }>(
        runtime,
        "GET",
        `/api/inventory/stock/${scarceProductId}`,
      );
      assert.equal(scarceStock.data.quantityReserved, 3);
      assert.equal(scarceStock.data.availableQuantity, 2);
      assert.ok(buyerUserId.length > 0);
    });

    it("retries a failed outbox row, rejects unversioned types, and honors an early cancellation", async () => {
      const eventId = newUuid();
      const orderId = newUuid();
      const occurredOnUtc = new Date().toISOString();
      await runtime.pool.query(
        `INSERT INTO orders.outbox_messages (id,type,content,occurred_on_utc,error,attempt_count,next_attempt_on_utc)
         VALUES ($1,'OrderCancelledDomainEvent.v1',$2::jsonb,now(),'Failed dispatch',1,now() - interval '1 second')`,
        [eventId, JSON.stringify({ id: eventId, occurredOnUtc, orderId, orderNumber: "RECOVERY", reason: "Cancelled" })],
      );
      // Only "<Name>.v1" types are dispatched: an old namespaced type is a failure, not an alias.
      const legacyId = newUuid();
      await runtime.pool.query(
        `INSERT INTO orders.outbox_messages (id,type,content,occurred_on_utc)
         VALUES ($1,'ModularMonolith.Modules.Orders.Domain.Orders.OrderCancelledDomainEvent','{}'::jsonb,now())`,
        [legacyId],
      );
      try {
        await drainAsyncPipeline(runtime);
        const legacy = await runtime.pool.query<{ error: string; attempt_count: number }>(
          "SELECT error, attempt_count FROM orders.outbox_messages WHERE id=$1 AND processed_on_utc IS NULL",
          [legacyId],
        );
        assert.equal(legacy.rowCount, 1);
        assert.match(legacy.rows[0]!.error, /Unsupported outbox event type/);
        assert.ok(legacy.rows[0]!.attempt_count >= 1);

        const delivered = await runtime.pool.query(
          `SELECT 1 FROM orders.outbox_messages
            WHERE id=$1 AND processed_on_utc IS NOT NULL AND error IS NULL AND next_attempt_on_utc IS NULL
              AND EXISTS (SELECT 1 FROM inventory.inbox_message_consumers WHERE inbox_message_id=$1)
              AND EXISTS (SELECT 1 FROM shipments.inbox_message_consumers WHERE inbox_message_id=$1)`,
          [eventId],
        );
        assert.equal(delivered.rowCount, 1, "The retried row must be delivered once to both consumers");

        const snapshot = {
          id: newUuid(), occurredOnUtc: new Date(), orderId, orderNumber: "RECOVERY", customerId: buyerUserId,
          shippingStreet: "100 Main", shippingCity: "Leeds", shippingCountry: "UK", shippingPostalCode: "LS1",
        };
        await runtime.eventBus.publish({
          ...snapshot, eventTypeName: "OrderPlacedIntegrationEvent", customerName: "Buyer",
          customerEmail: "buyer@example.test", items: [],
        });
        await runtime.eventBus.publish({
          ...snapshot, id: newUuid(), eventTypeName: "OrderStockReservedIntegrationEvent",
          recipientName: "Buyer", reservedItems: [],
        });
        await drainAsyncPipeline(runtime);
        const late = await runtime.pool.query<{ count: string }>(
          `SELECT ((SELECT count(*) FROM inventory.stock_reservations WHERE order_id=$1)
                 + (SELECT count(*) FROM shipments.shipments WHERE order_id=$1))::text AS count`,
          [orderId],
        );
        assert.equal(late.rows[0]!.count, "0", "A late reservation or shipment must not be created");
      } finally {
        await runtime.pool.query("DELETE FROM orders.outbox_messages WHERE id=$1", [legacyId]);
      }
    });

    it("OIDC mode JIT provisions external users, rejects email collisions, disables local auth, and exercises OTLP + DB helpers", async () => {
      const rsaPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const rsaJwk = { ...rsaPair.publicKey.export({ format: "jwk" }), kid: "oidc-test-kid" };

      const mockIdp = http.createServer((req, res) => {
        const addr = mockIdp.address() as AddressInfo;
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        if (req.url === "/.well-known/openid-configuration") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({ issuer: baseUrl, jwks_uri: `${baseUrl}/jwks.json` }),
          );
          return;
        }
        if (req.url === "/jwks.json") {
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ keys: [rsaJwk] }));
          return;
        }
        if (req.url === "/v1/traces") {
          res.writeHead(200).end();
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => mockIdp.listen(0, "127.0.0.1", resolve));
      const idpPort = (mockIdp.address() as AddressInfo).port;
      const authority = `http://127.0.0.1:${idpPort}`;

      const signOidc = (payload: Record<string, unknown>): string => {
        const header = Buffer.from(
          JSON.stringify({ alg: "RS256", typ: "JWT", kid: "oidc-test-kid" }),
        ).toString("base64url");
        const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
        const signer = createSign("RSA-SHA256");
        signer.update(`${header}.${body}`);
        return `${header}.${body}.${signer.sign(rsaPair.privateKey).toString("base64url")}`;
      };

      const prevExporter = getSpanExporter();
      const oidcConfig = loadAppConfig({
        ...TEST_TRANSPORT_ENV,
        DATABASE_URL: TEST_DATABASE_URL,
        Database__ApplyMigrationsOnStartup: "false",
        Database__SeedDemoData: "false",
        Authentication__Mode: "Oidc",
        Authentication__Oidc__Authority: authority,
        Authentication__Oidc__Audience: "modular-monolith-web",
        Authentication__Oidc__RequireHttpsMetadata: "false",
        Authentication__Oidc__AutoProvisionUsers: "true",
        OTEL_EXPORTER_OTLP_ENDPOINT: authority,
      });

      const oidcRuntime = await bootstrapModularMonolithApp(oidcConfig);
      try {
        // Local register/login disabled in OIDC mode
        assert.equal(
          (
            await reqJson(oidcRuntime, "POST", "/api/users/register", {
              body: { email: "x@y.io", password: "Password123!", firstName: "A", lastName: "B" },
            })
          ).status,
          400,
        );
        assert.equal(
          (
            await reqJson(oidcRuntime, "POST", "/api/users/login", {
              body: { email: "x@y.io", password: "Password123!" },
            })
          ).status,
          400,
        );

        const nowSec = Math.floor(Date.now() / 1000);
        // Brand-new external user -> JIT provisioned automatically
        const extSub = `oidc-${newUuid().slice(-8)}`;
        const extEmail = `${extSub}@sso.example.com`;
        const extToken = signOidc({
          sub: extSub,
          email: extEmail,
          given_name: "External",
          family_name: "Buyer",
          iss: authority,
          aud: "modular-monolith-web",
          exp: nowSec + 300,
        });

        const extMe = await reqJson<{ email: string; firstName: string }>(
          oidcRuntime,
          "GET",
          "/api/users/me",
          { token: extToken },
        );
        assert.equal(extMe.status, 200);
        assert.equal(extMe.data.email, extEmail);

        // Place an order immediately BEFORE outbox syncs orders.customers -> exercises fallback customer creation!
        const activeProducts = await reqJson<{ items: Array<{ id: string }> }>(
          oidcRuntime,
          "GET",
          "/api/catalog/products?status=Active",
        );
        const firstActiveId = activeProducts.data.items[0]?.id;
        assert.ok(firstActiveId);

        const fallbackOrder = await reqJson<{ orderId: string }>(
          oidcRuntime,
          "POST",
          "/api/orders",
          {
            token: extToken,
            body: {
              shippingStreet: "1 SSO Plaza",
              shippingCity: "Seattle",
              shippingCountry: "USA",
              shippingPostalCode: "98101",
              items: [{ productId: firstActiveId, quantity: 1 }],
            },
          },
        );
        assert.equal(fallbackOrder.status, 201);

        // External user matching existing local email must not link the new subject
        const linkToken = signOidc({
          sub: `linked-${newUuid().slice(-8)}`,
          email: "buyer@example.com",
          given_name: "Liam",
          family_name: "O'Connor",
          iss: authority,
          aud: "modular-monolith-web",
          exp: nowSec + 300,
        });
        const linkedMe = await reqJson<{ email: string }>(oidcRuntime, "GET", "/api/users/me", {
          token: linkToken,
        });
        assert.equal(linkedMe.status, 401);

        // Token with no identity claim -> 401
        const noSubToken = signOidc({
          iss: authority,
          aud: "modular-monolith-web",
          exp: nowSec + 300,
        });
        assert.equal(
          (await reqJson(oidcRuntime, "GET", "/api/users/me", { token: noSubToken })).status,
          401,
        );

        // Database infrastructure edge cases: nested runInSchemaTransaction, rollback, idempotent inbox redelivery, non-connectionString pool
        let innerInvocations = 0;
        interface DummyEvent extends IIntegrationEvent {
          readonly eventTypeName: "DummyTestIntegrationEvent";
        }
        const idempotentHandler = createIdempotentIntegrationEventHandler<DummyEvent>({
          pool: oidcRuntime.pool,
          schemaName: "orders",
          consumerName: "test.idempotent",
          innerHandler: {
            handlerTypeName: "TestIdempotentConsumer",
            async handle() {
              innerInvocations += 1;
            },
          },
        });
        const dummyEvent: DummyEvent = {
          id: newUuid(),
          eventTypeName: "DummyTestIntegrationEvent",
          occurredOnUtc: new Date(),
        };
        await Promise.all([idempotentHandler.handle(dummyEvent), idempotentHandler.handle(dummyEvent)]);
        assert.equal(innerInvocations, 1, "Concurrent deliveries must run the subscriber once");
        await idempotentHandler.handle(dummyEvent);
        assert.equal(innerInvocations, 1, "A redelivery after commit must be skipped by the consumer receipt");

        let afterCommitCalled = false;
        await runInSchemaTransaction(oidcRuntime.pool, "orders", async (tx1) => {
          tx1.onAfterCommit(() => {
            afterCommitCalled = true;
          });
          await runInSchemaTransaction(oidcRuntime.pool, "orders", async (tx2) => {
            assert.equal(tx1, tx2, "Nested schema transaction should reuse active context");
          });
        });
        assert.equal(afterCommitCalled, true);

        await assert.rejects(
          () =>
            runInSchemaTransaction(oidcRuntime.pool, "orders", async () => {
              throw new Error("force-rollback");
            }),
          /force-rollback/,
        );

        // Host/port createPgPool path
        const parsedUrl = new URL(TEST_DATABASE_URL);
        const hostPool = createPgPool(
          parseDatabaseConnection(
            `Host=${parsedUrl.hostname};Port=${parsedUrl.port || "5432"};Database=${parsedUrl.pathname.slice(1)};Username=${decodeURIComponent(parsedUrl.username)};Password=${decodeURIComponent(parsedUrl.password)};`,
          ),
        );
        try {
          const res = await hostPool.query<{ ok: number }>("SELECT 1 AS ok");
          assert.equal(res.rows[0]?.ok, 1);
        } finally {
          await hostPool.end();
        }
      } finally {
        await oidcRuntime.shutdown();
        setSpanExporter(prevExporter);
        mockIdp.close();
      }
    });
  },
);

describe(
  "Outbox workers and consumer concurrency (integration)",
  { skip: TEST_DATABASE_URL.length === 0 },
  () => {
    // A scratch schema with the two outbox tables, so the application's own workers never see these rows.
    const SCHEMA = "outbox_workers_test";
    let pool: PgPool;

    interface ProbeDomainEvent extends IDomainEvent {
      readonly seq: number;
    }
    interface ProbeIntegrationEvent extends IIntegrationEvent {
      readonly eventTypeName: "OutboxProbeIntegrationEvent";
      readonly seq: number;
    }

    interface Gate {
      readonly promise: Promise<void>;
      readonly open: () => void;
    }
    function gate(): Gate {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { promise, open };
    }
    /** Fails the test instead of hanging when a latch is never released. */
    function within<T>(promise: Promise<T>, what: string, ms = 20_000): Promise<T> {
      let timer!: NodeJS.Timeout;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), ms);
      });
      return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
    }

    /**
     * Resolves `allIdle` once that many workers found nothing to claim and went to wait for a wake-up.
     * It also puts the fallback poll out of reach, so only a pulse or a full batch can wake a worker.
     */
    class ProbeSignal extends OutboxWakeupSignal {
      public readonly allIdle = gate();
      private waits = 0;

      public constructor(private readonly workers: number) {
        super();
      }

      public override waitForSignalOrTimeout(): Promise<void> {
        this.waits += 1;
        if (this.waits === this.workers) {
          this.allIdle.open();
        }
        return super.waitForSignalOrTimeout(60 * 60 * 1000);
      }
    }

    function probeProcessor(signal: OutboxWakeupSignal, handle: (ev: ProbeDomainEvent) => Promise<void>): ModuleOutboxProcessor {
      const serializer = new OutboxSerializerRegistry();
      serializer.register("Test.OutboxProbeDomainEvent", (raw) => ({
        id: String(raw["id"]),
        eventType: "Test.OutboxProbeDomainEvent",
        occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
        seq: Number(raw["seq"]),
      }));
      return new ModuleOutboxProcessor({
        pool,
        schemaName: SCHEMA,
        contextName: "OutboxProbe",
        signal,
        serializer,
        activityTracker: new OutboxActivityTracker(),
        handlers: [
          {
            handlerName: "Test.OutboxProbeDomainEventHandler",
            eventType: "Test.OutboxProbeDomainEvent",
            handle: (ev) => handle(ev as ProbeDomainEvent),
          },
        ],
        options: { maxAttempts: 3, retryDelaySeconds: 0, retentionDays: 0 },
      });
    }

    /** Writes `count` pending messages whose occurred_on_utc follows their sequence number. */
    async function insertProbeMessages(count: number): Promise<string[]> {
      const ids = Array.from({ length: count }, () => newUuid());
      const occurredOnUtc = new Date().toISOString();
      await pool.query(
        `INSERT INTO ${SCHEMA}.outbox_messages (id, type, content, occurred_on_utc)
         SELECT m.id, 'OutboxProbeDomainEvent.v1',
                jsonb_build_object('id', m.id, 'occurredOnUtc', $2::text, 'seq', m.seq - 1),
                $2::timestamptz + (m.seq * interval '1 millisecond')
         FROM unnest($1::uuid[]) WITH ORDINALITY AS m(id, seq)`,
        [ids, occurredOnUtc],
      );
      return ids;
    }

    before(async () => {
      pool = createPgPool({ connectionString: TEST_DATABASE_URL }, 16);
      await pool.query(
        `DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
         CREATE SCHEMA ${SCHEMA};
         CREATE TABLE ${SCHEMA}.outbox_message_consumers (
             outbox_message_id uuid NOT NULL,
             name character varying(500) NOT NULL,
             CONSTRAINT pk_outbox_message_consumers PRIMARY KEY (outbox_message_id, name)
         );
         CREATE TABLE ${SCHEMA}.outbox_messages (
             id uuid NOT NULL,
             type character varying(300) NOT NULL,
             content jsonb NOT NULL,
             trace_parent character varying(128),
             occurred_on_utc timestamp with time zone NOT NULL,
             processed_on_utc timestamp with time zone,
             error character varying(2000),
             attempt_count integer NOT NULL DEFAULT 0,
             next_attempt_on_utc timestamp with time zone,
             CONSTRAINT pk_outbox_messages PRIMARY KEY (id)
         );`,
      );
    });

    after(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await pool.end();
    });

    it("several outbox workers dispatch 200 messages exactly once each, side by side", async () => {
      const workers = 4;
      const messages = 200;
      const handledCount = new Map<string, number>();
      const twoInFlight = gate();
      const allHandled = gate();
      let inFlight = 0;
      let maxInFlight = 0;

      const signal = new ProbeSignal(workers);
      const processor = probeProcessor(signal, async (ev) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight >= 2) {
          twoInFlight.open();
        }
        try {
          // Every dispatch waits here until two workers are dispatching at the same moment.
          await within(twoInFlight.promise, "a second worker to dispatch alongside the first");
        } finally {
          inFlight -= 1;
        }
        handledCount.set(ev.id, (handledCount.get(ev.id) ?? 0) + 1);
        if (handledCount.size === messages) {
          allHandled.open();
        }
      });

      processor.start(workers);
      try {
        await within(signal.allIdle.promise, "every worker to go idle on the empty outbox");
        const ids = await insertProbeMessages(messages);
        // One pulse wakes one worker; the others join because each full batch wakes one more.
        signal.pulse();
        await within(allHandled.promise, `${messages} messages to be dispatched`);
        await processor.stop();

        assert.ok(maxInFlight >= 2 && maxInFlight <= workers, `expected 2..${workers} dispatches in flight, saw ${maxInFlight}`);
        assert.deepEqual([...handledCount.keys()].sort(), [...ids].sort());
        assert.ok([...handledCount.values()].every((count) => count === 1), "every message is dispatched exactly once");
        const rows = await pool.query<{ processed: number; retried: number; consumers: number }>(
          `SELECT (SELECT COUNT(*)::int FROM ${SCHEMA}.outbox_messages
                    WHERE id = ANY($1::uuid[]) AND processed_on_utc IS NOT NULL AND error IS NULL) AS processed,
                  (SELECT COUNT(*)::int FROM ${SCHEMA}.outbox_messages
                    WHERE id = ANY($1::uuid[]) AND attempt_count > 0) AS retried,
                  (SELECT COUNT(*)::int FROM ${SCHEMA}.outbox_message_consumers
                    WHERE outbox_message_id = ANY($1::uuid[])) AS consumers`,
          [ids],
        );
        assert.deepEqual(rows.rows[0], { processed: messages, retried: 0, consumers: messages });
      } finally {
        twoInFlight.open();
        await processor.stop();
      }
    });

    it("one outbox worker and ConsumerConcurrency 1 handle events in outbox order", async () => {
      const messages = 60;
      const { bus, subscriptions } = createEventBus({
        transport: "InMemory",
        rabbitMq: { connectionString: "", exchange: "integration-events" },
        channelCapacity: 16,
        maxDeliveryAttempts: 1,
        initialRetryDelayMs: 0,
        consumerConcurrency: 1,
      });
      const dispatched: number[] = [];
      const handled: number[] = [];
      const allHandled = gate();
      let inFlight = 0;
      let maxInFlight = 0;
      subscriptions.subscribe<ProbeIntegrationEvent>({
        eventTypeName: "OutboxProbeIntegrationEvent",
        name: "outbox-probe.ordered",
        handler: {
          handlerTypeName: "OrderedProbeConsumer",
          async handle(ev: ProbeIntegrationEvent) {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            // A database round trip gives a later delivery every chance to overtake this one.
            await pool.query("SELECT 1");
            handled.push(ev.seq);
            inFlight -= 1;
            if (handled.length === messages) {
              allHandled.open();
            }
          },
        },
      });

      const signal = new ProbeSignal(1);
      const processor = probeProcessor(signal, async (ev) => {
        dispatched.push(ev.seq);
        await bus.publish<ProbeIntegrationEvent>({
          id: ev.id,
          eventTypeName: "OutboxProbeIntegrationEvent",
          occurredOnUtc: ev.occurredOnUtc,
          seq: ev.seq,
        });
      });

      await bus.start();
      processor.start(1);
      try {
        await within(signal.allIdle.promise, "the worker to go idle on the empty outbox");
        await insertProbeMessages(messages);
        signal.pulse();
        await within(allHandled.promise, `${messages} events to be handled`);
        await processor.stop();

        const inOrder = Array.from({ length: messages }, (_, seq) => seq);
        assert.deepEqual(dispatched, inOrder);
        assert.deepEqual(handled, inOrder);
        assert.equal(maxInFlight, 1);
      } finally {
        await processor.stop();
        await bus.stop();
      }
    });

    it(
      "a RabbitMQ queue hands ConsumerConcurrency deliveries to the handler at a time",
      { skip: TEST_TRANSPORT_ENV["EventBus__Transport"]!.toLowerCase() !== "rabbitmq" },
      async () => {
        const concurrency = 3;
        const messages = concurrency + 2;
        const runId = newUuid().slice(-12);
        const subscriptionName = `outbox-probe.prefetch-${runId}`;
        const { bus, subscriptions, diagnostics } = createEventBus({
          transport: "RabbitMq",
          rabbitMq: {
            connectionString: TEST_TRANSPORT_ENV["EventBus__RabbitMq__ConnectionString"]!,
            exchange: `outbox-probe-${runId}`,
          },
          channelCapacity: 16,
          maxDeliveryAttempts: 1,
          initialRetryDelayMs: 0,
          consumerConcurrency: concurrency,
        });
        const slotsBusy = gate();
        const release = gate();
        const allHandled = gate();
        let inFlight = 0;
        let maxInFlight = 0;
        let handled = 0;
        subscriptions.subscribe<ProbeIntegrationEvent>({
          eventTypeName: "OutboxProbeIntegrationEvent",
          name: subscriptionName,
          handler: {
            handlerTypeName: "PrefetchProbeConsumer",
            async handle() {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              if (inFlight === concurrency) {
                slotsBusy.open();
              }
              await release.promise;
              inFlight -= 1;
              handled += 1;
              if (handled === messages) {
                allHandled.open();
              }
            },
          },
        });

        await bus.start();
        try {
          for (let seq = 0; seq < messages; seq += 1) {
            await bus.publish<ProbeIntegrationEvent>({
              id: newUuid(),
              eventTypeName: "OutboxProbeIntegrationEvent",
              occurredOnUtc: new Date(),
              seq,
            });
          }
          await within(slotsBusy.promise, `${concurrency} deliveries of one queue in flight together`);
          // The broker holds back the rest: unacked deliveries here plus the messages still ready in the queue.
          assert.equal(inFlight, concurrency);
          assert.equal(await bus.pendingCount(subscriptionName), messages);

          release.open();
          await within(allHandled.promise, "every delivery to be handled");
          assert.equal(maxInFlight, concurrency);
          assert.equal(await diagnostics.waitForIdle(5000), true);
          assert.equal(await bus.pendingCount(subscriptionName), 0, "every delivery was acked on its own");
        } finally {
          release.open();
          await bus.stop();
        }
      },
    );

    it("the pool guard follows the connections of this process", async () => {
      const env = {
        ...TEST_TRANSPORT_ENV,
        DATABASE_URL: TEST_DATABASE_URL,
        ASPNETCORE_ENVIRONMENT: "Development",
        Database__SeedDemoData: "false",
      };
      // A single process owns all 64 connections and runs the configured 4 workers per module.
      const single = await bootstrapModularMonolithApp(loadAppConfig(env));
      try {
        assert.equal(single.outboxWorkers, 4);
      } finally {
        await single.shutdown();
      }
      // One of six worker processes owns 10 connections, which leaves room for one worker per module.
      const shared = await bootstrapModularMonolithApp(loadAppConfig({ ...env, Server__Workers: "6" }));
      try {
        assert.equal(shared.outboxWorkers, 1);
      } finally {
        await shared.shutdown();
      }
      // Seven processes would leave 9 connections each, fewer than the two per module the in-memory bus needs.
      await assert.rejects(
        bootstrapModularMonolithApp(loadAppConfig({ ...env, Server__Workers: "7" })),
        /Server__Workers=7 leaves each process 9 of the 64 database connections, but 5 modules need at least 10/,
      );
    });
  },
);
