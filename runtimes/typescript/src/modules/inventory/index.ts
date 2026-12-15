import { InventoryDb } from "./database/inventory-db.js";
import { Hono } from "hono";
import type { Clock, DomainEventHandler } from "../../common/kernel.js";
import type { DbQueryExecutor } from "../../common/database.js";
import type { IEventBus } from "../../common/event-bus/events.js";
import type { EventBusSubscriptions } from "../../common/event-bus/subscriptions.js";
import { subscribeIdempotent } from "../../common/inbox/inbox.js";
import { ModuleOutboxProcessor, type OutboxActivityTracker, type OutboxOptions, OutboxSerializerRegistry, OutboxWakeupSignal } from "../../common/outbox/outbox.js";
import { type ModuleSchemaRegistry } from "../../common/migration.js";
import { type PgPool } from "../../common/database.js";
import type { AppHttpEnv } from "../../common/web/api-results.js";
import { AdjustStockCommandHandler, createLowStockDetectedDomainEventHandler, registerAdjustStockEndpoint } from "./features/adjust-stock.js";
import { CreatePurchaseOrderCommandHandler, registerCreatePurchaseOrderEndpoint } from "./features/create-purchase-order.js";
import { ReceivePurchaseOrderCommandHandler, registerReceivePurchaseOrderEndpoint } from "./features/receive-purchase-order.js";
import { CancelPurchaseOrderCommandHandler, registerCancelPurchaseOrderEndpoint } from "./features/cancel-purchase-order.js";
import { GetPurchaseOrdersQueryHandler, registerGetPurchaseOrdersEndpoint } from "./features/get-purchase-orders.js";
import { CommitDispatchedStockCommandHandler, createInventoryShipmentDispatchedIntegrationEventHandler } from "./features/commit-dispatched-stock.js";
import { GetStockByProductQueryHandler, registerGetStockByProductEndpoint } from "./features/get-stock-by-product.js";
import { GetStockItemsQueryHandler, registerGetStockItemsEndpoint } from "./features/get-stock-items.js";
import { GetStockMovementsQueryHandler, registerGetStockMovementsEndpoint } from "./features/get-stock-movements.js";
import { MarkStockDiscontinuedCommandHandler, createProductDiscontinuedIntegrationEventHandler } from "./features/mark-stock-discontinued.js";
import { createOrderPlacedIntegrationEventHandler, createOrderStockRejectedDomainEventHandler, createOrderStockReservedDomainEventHandler, ReserveOrderStockCommandHandler } from "./features/reserve-order-stock.js";
import { createProductPublishedIntegrationEventHandler, ProvisionStockItemCommandHandler } from "./features/provision-stock-item.js";
import { DemoOpeningStock } from "./features/demo-opening-stock.js";
import { createInventoryOrderCancelledIntegrationEventHandler, ReleaseOrderStockCommandHandler } from "./features/release-order-stock.js";
import { RestockItemCommandHandler, registerRestockItemEndpoint } from "./features/restock-item.js";
import type { LowStockDetectedDomainEvent, OrderStockRejectedDomainEvent, OrderStockReservedDomainEvent, ReservedLineSnapshot } from "./domain/index.js";
import { migrateInventoryModule } from "./database/migrations.js";
import { INVENTORY_SCHEMA } from "./database/schema.js";


import type { ProductDiscontinuedIntegrationEvent, ProductPublishedIntegrationEvent } from "../catalog/contracts/index.js";
import type { OrderCancelledIntegrationEvent, OrderPlacedIntegrationEvent } from "../orders/contracts/index.js";
import type { ShipmentDispatchedIntegrationEvent } from "../shipments/contracts/index.js";

export { INVENTORY_SCHEMA, migrateInventoryModule };

export interface InventoryModuleRegistration {
  readonly router: Hono<AppHttpEnv>;
  readonly outboxProcessor: ModuleOutboxProcessor;
  /** Gives the demo catalog its opening warehouse count when it is published. */
  readonly enableDemoOpeningStock: () => void;
}

export function registerInventoryModule(deps: {
  pool: PgPool;
  dbQuery: DbQueryExecutor;
  eventBus: IEventBus;
  subscriptions: EventBusSubscriptions;
  clock: Clock;
  schemaRegistry: ModuleSchemaRegistry;
  outboxActivityTracker: OutboxActivityTracker;
  outboxOptions: OutboxOptions;
}): InventoryModuleRegistration {
  deps.schemaRegistry.register({
    moduleName: "Inventory",
    schemaName: INVENTORY_SCHEMA,
    dbContext: "InventoryDbContext",
  });

  const wakeupSignal = new OutboxWakeupSignal();
  const db = new InventoryDb(deps.pool, wakeupSignal);

  const openingStock = new DemoOpeningStock();
  const provisionStockItemHandler = new ProvisionStockItemCommandHandler({
    db,
    clock: deps.clock,
  });
  const restockItemHandler = new RestockItemCommandHandler({
    db,
    clock: deps.clock,
  });
  const adjustStockHandler = new AdjustStockCommandHandler({
    db,
    clock: deps.clock,
  });
  const reserveOrderStockHandler = new ReserveOrderStockCommandHandler({
    db,
    clock: deps.clock,
  });
  const releaseOrderStockHandler = new ReleaseOrderStockCommandHandler({
    db,
    clock: deps.clock,
  });
  const commitDispatchedStockHandler = new CommitDispatchedStockCommandHandler({
    db,
    clock: deps.clock,
  });
  const markStockDiscontinuedHandler = new MarkStockDiscontinuedCommandHandler({
    db,
    clock: deps.clock,
  });

  const getStockItemsHandler = new GetStockItemsQueryHandler(deps.dbQuery);
  const getStockByProductHandler = new GetStockByProductQueryHandler(deps.dbQuery);
  const getStockMovementsHandler = new GetStockMovementsQueryHandler(deps.dbQuery);

  const serializer = createInventoryOutboxSerializer();

  const domainHandlers: readonly DomainEventHandler[] = [
    createOrderStockReservedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<OrderStockReservedDomainEvent> as DomainEventHandler,
    createOrderStockRejectedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<OrderStockRejectedDomainEvent> as DomainEventHandler,
    createLowStockDetectedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<LowStockDetectedDomainEvent> as DomainEventHandler,
  ];

  const outboxProcessor = new ModuleOutboxProcessor({
    pool: deps.pool,
    schemaName: INVENTORY_SCHEMA,
    contextName: "InventoryDbContext",
    signal: wakeupSignal,
    serializer,
    activityTracker: deps.outboxActivityTracker,
    handlers: domainHandlers,
    options: deps.outboxOptions,
  });

  registerInventoryInboxSubscriptions({
    pool: deps.pool,
    schemaName: INVENTORY_SCHEMA,
    subscriptions: deps.subscriptions,
    provisionStockItemHandler,
    openingStock,
    markStockDiscontinuedHandler,
    reserveOrderStockHandler,
    releaseOrderStockHandler,
    commitDispatchedStockHandler,
  });

  const router = createInventoryRouter({
    createPurchaseOrderHandler: new CreatePurchaseOrderCommandHandler({ db, clock: deps.clock }),
    receivePurchaseOrderHandler: new ReceivePurchaseOrderCommandHandler({ db, clock: deps.clock }),
    cancelPurchaseOrderHandler: new CancelPurchaseOrderCommandHandler({ db, clock: deps.clock }),
    getPurchaseOrdersHandler: new GetPurchaseOrdersQueryHandler(deps.dbQuery),
    getStockItemsHandler,
    getStockByProductHandler,
    restockItemHandler,
    adjustStockHandler,
    getStockMovementsHandler,
  });

  return {
    router,
    outboxProcessor,
    enableDemoOpeningStock: () => openingStock.enable(),
  };
}

export function createInventoryOutboxSerializer(): OutboxSerializerRegistry {
  const serializer = new OutboxSerializerRegistry();
  serializer.register("Inventory.OrderStockReservedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Inventory.OrderStockReservedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    customerId: typeof raw["customerId"] === "string" ? raw["customerId"] : null,
    orderId: String(raw["orderId"]),
    orderNumber: String(raw["orderNumber"]),
    recipientName: String(raw["recipientName"]),
    shippingStreet: String(raw["shippingStreet"]),
    shippingCity: String(raw["shippingCity"]),
    shippingCountry: String(raw["shippingCountry"]),
    shippingPostalCode: String(raw["shippingPostalCode"]),
    reservedItems: ((raw["reservedItems"] as ReservedLineSnapshot[] | undefined) ?? []).map(
      (i) => ({
        productId: String(i.productId),
        sku: String(i.sku),
        productName: String(i.productName),
        quantity: Number(i.quantity),
      }),
    ),
  }));
  serializer.register("Inventory.OrderStockRejectedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Inventory.OrderStockRejectedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    orderId: String(raw["orderId"]),
    orderNumber: String(raw["orderNumber"]),
    reason: String(raw["reason"]),
  }));
  serializer.register("Inventory.LowStockDetectedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Inventory.LowStockDetectedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    productId: String(raw["productId"]),
    sku: String(raw["sku"]),
    productName: String(raw["productName"]),
    availableQuantity: Number(raw["availableQuantity"]),
    reorderThreshold: Number(raw["reorderThreshold"]),
  }));
  return serializer;
}

export function registerInventoryInboxSubscriptions(deps: {
  pool: PgPool;
  schemaName: string;
  subscriptions: EventBusSubscriptions;
  provisionStockItemHandler: ProvisionStockItemCommandHandler;
  openingStock: DemoOpeningStock;
  markStockDiscontinuedHandler: MarkStockDiscontinuedCommandHandler;
  reserveOrderStockHandler: ReserveOrderStockCommandHandler;
  releaseOrderStockHandler: ReleaseOrderStockCommandHandler;
  commitDispatchedStockHandler: CommitDispatchedStockCommandHandler;
}): void {
  subscribeIdempotent<ProductPublishedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "ProductPublishedIntegrationEvent",
    name: "inventory.product-published",
    handler: createProductPublishedIntegrationEventHandler(deps.provisionStockItemHandler, deps.openingStock),
  });

  subscribeIdempotent<ProductDiscontinuedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "ProductDiscontinuedIntegrationEvent",
    name: "inventory.product-discontinued",
    handler: createProductDiscontinuedIntegrationEventHandler(
        deps.markStockDiscontinuedHandler,
      ),
  });

  subscribeIdempotent<OrderPlacedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "OrderPlacedIntegrationEvent",
    name: "inventory.order-placed",
    handler: createOrderPlacedIntegrationEventHandler(deps.reserveOrderStockHandler),
  });

  subscribeIdempotent<OrderCancelledIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "OrderCancelledIntegrationEvent",
    name: "inventory.order-cancelled",
    handler: createInventoryOrderCancelledIntegrationEventHandler(
        deps.releaseOrderStockHandler,
      ),
  });

  subscribeIdempotent<ShipmentDispatchedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "ShipmentDispatchedIntegrationEvent",
    name: "inventory.shipment-dispatched",
    handler: createInventoryShipmentDispatchedIntegrationEventHandler(
        deps.commitDispatchedStockHandler,
      ),
  });
}

export interface InventoryEndpointsDeps {
  readonly createPurchaseOrderHandler: CreatePurchaseOrderCommandHandler;
  readonly receivePurchaseOrderHandler: ReceivePurchaseOrderCommandHandler;
  readonly cancelPurchaseOrderHandler: CancelPurchaseOrderCommandHandler;
  readonly getPurchaseOrdersHandler: GetPurchaseOrdersQueryHandler;
  readonly getStockItemsHandler: GetStockItemsQueryHandler;
  readonly getStockByProductHandler: GetStockByProductQueryHandler;
  readonly restockItemHandler: RestockItemCommandHandler;
  readonly adjustStockHandler: AdjustStockCommandHandler;
  readonly getStockMovementsHandler: GetStockMovementsQueryHandler;
}

export function createInventoryRouter(deps: InventoryEndpointsDeps): Hono<AppHttpEnv> {
  const router = new Hono<AppHttpEnv>();

  registerCreatePurchaseOrderEndpoint(router, deps.createPurchaseOrderHandler);
  registerReceivePurchaseOrderEndpoint(router, deps.receivePurchaseOrderHandler);
  registerCancelPurchaseOrderEndpoint(router, deps.cancelPurchaseOrderHandler);
  registerGetPurchaseOrdersEndpoint(router, deps.getPurchaseOrdersHandler);

  registerGetStockItemsEndpoint(router, deps);
  registerGetStockByProductEndpoint(router, deps);
  registerRestockItemEndpoint(router, deps);
  registerAdjustStockEndpoint(router, deps);
  registerGetStockMovementsEndpoint(router, deps);

  return router;
}
