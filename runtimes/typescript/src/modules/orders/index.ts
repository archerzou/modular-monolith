import { OrdersDb } from "./database/orders-db.js";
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
import type { ICatalogPublicApi } from "../catalog/contracts/index.js";
import { CancelOrderCommandHandler, createOrderCancelledDomainEventHandler, registerCancelOrderEndpoint } from "./features/cancel-order.js";
import { ConfirmOrderStockCommandHandler, createOrdersOrderStockReservedIntegrationEventHandler } from "./features/confirm-order-stock.js";
import { GetOrderByIdQueryHandler, registerGetOrderByIdEndpoint } from "./features/get-order-by-id.js";
import { GetOrdersOverviewQueryHandler, registerGetOrdersOverviewEndpoint } from "./features/get-orders-overview.js";
import { GetOrdersQueryHandler, registerGetOrdersEndpoint } from "./features/get-orders.js";
import { MarkOrderDeliveredCommandHandler, createOrdersShipmentDeliveredIntegrationEventHandler } from "./features/mark-order-delivered.js";
import { MarkOrderShippedCommandHandler, createOrdersShipmentDispatchedIntegrationEventHandler } from "./features/mark-order-shipped.js";
import { MarkOrderFulfilmentStartedCommandHandler, createShipmentFulfilmentStartedIntegrationEventHandler } from "./features/mark-order-fulfilment-started.js";
import { createOrderPlacedDomainEventHandler, PlaceOrderCommandHandler, registerPlaceOrderEndpoint } from "./features/place-order.js";
import { createOrdersOrderStockRejectedIntegrationEventHandler, RejectOrderStockCommandHandler } from "./features/reject-order-stock.js";
import { createOrdersUserRegisteredIntegrationEventHandler, UpsertCustomerCommandHandler } from "./features/upsert-customer.js";
import type { OrderCancelledDomainEvent, OrderLineSnapshot, OrderPlacedDomainEvent } from "./domain/index.js";

import { migrateOrdersModule } from "./database/migrations.js";
import { ORDERS_SCHEMA } from "./database/schema.js";

import type { OrderStockRejectedIntegrationEvent, OrderStockReservedIntegrationEvent } from "../inventory/contracts/index.js";
import type { ShipmentDeliveredIntegrationEvent, ShipmentDispatchedIntegrationEvent, ShipmentFulfilmentStartedIntegrationEvent } from "../shipments/contracts/index.js";
import type { UserProfileUpdatedIntegrationEvent, UserRegisteredIntegrationEvent } from "../users/contracts/index.js";
import { createOrdersUserProfileUpdatedIntegrationEventHandler } from "./features/update-customer-profile.js";

export { ORDERS_SCHEMA, migrateOrdersModule };

export interface OrdersModuleRegistration {
  readonly router: Hono<AppHttpEnv>;
  readonly outboxProcessor: ModuleOutboxProcessor;
}

export function registerOrdersModule(deps: {
  pool: PgPool;
  dbQuery: DbQueryExecutor;
  eventBus: IEventBus;
  subscriptions: EventBusSubscriptions;
  catalogPublicApi: ICatalogPublicApi;
  clock: Clock;
  schemaRegistry: ModuleSchemaRegistry;
  outboxActivityTracker: OutboxActivityTracker;
  outboxOptions: OutboxOptions;
}): OrdersModuleRegistration {
  deps.schemaRegistry.register({
    moduleName: "Orders",
    schemaName: ORDERS_SCHEMA,
    dbContext: "OrdersDbContext",
  });

  const wakeupSignal = new OutboxWakeupSignal();
  const db = new OrdersDb(deps.pool, wakeupSignal);

  const upsertCustomerHandler = new UpsertCustomerCommandHandler({
    db,
    clock: deps.clock,
  });
  const placeOrderHandler = new PlaceOrderCommandHandler({
    db,
    catalogPublicApi: deps.catalogPublicApi,
    clock: deps.clock,
  });
  const cancelOrderHandler = new CancelOrderCommandHandler({
    db,
    clock: deps.clock,
  });
  const confirmOrderStockHandler = new ConfirmOrderStockCommandHandler({
    db,
    clock: deps.clock,
  });
  const rejectOrderStockHandler = new RejectOrderStockCommandHandler({
    db,
    clock: deps.clock,
  });
  const markOrderShippedHandler = new MarkOrderShippedCommandHandler({
    db,
    clock: deps.clock,
  });
  const markOrderDeliveredHandler = new MarkOrderDeliveredCommandHandler({
    db,
    clock: deps.clock,
  });
  const markOrderFulfilmentStartedHandler = new MarkOrderFulfilmentStartedCommandHandler({
    db,
    clock: deps.clock,
  });

  const getOrderByIdHandler = new GetOrderByIdQueryHandler(deps.dbQuery);
  const getOrdersHandler = new GetOrdersQueryHandler(deps.dbQuery);
  const getOrdersOverviewHandler = new GetOrdersOverviewQueryHandler(deps.dbQuery);

  const serializer = createOrdersOutboxSerializer();

  const domainHandlers: readonly DomainEventHandler[] = [
    createOrderPlacedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<OrderPlacedDomainEvent> as DomainEventHandler,
    createOrderCancelledDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<OrderCancelledDomainEvent> as DomainEventHandler,
  ];

  const outboxProcessor = new ModuleOutboxProcessor({
    pool: deps.pool,
    schemaName: ORDERS_SCHEMA,
    contextName: "OrdersDbContext",
    signal: wakeupSignal,
    serializer,
    activityTracker: deps.outboxActivityTracker,
    handlers: domainHandlers,
    options: deps.outboxOptions,
  });

  registerOrdersInboxSubscriptions({
    pool: deps.pool,
    schemaName: ORDERS_SCHEMA,
    subscriptions: deps.subscriptions,
    upsertCustomerHandler,
    confirmOrderStockHandler,
    rejectOrderStockHandler,
    markOrderShippedHandler,
    markOrderDeliveredHandler,
    markOrderFulfilmentStartedHandler,
  });

  const router = createOrdersRouter({
    placeOrderHandler,
    getOrdersHandler,
    getOrderByIdHandler,
    getOrdersOverviewHandler,
    cancelOrderHandler,
  });

  return {
    router,
    outboxProcessor,
  };
}

export function createOrdersOutboxSerializer(): OutboxSerializerRegistry {
  const serializer = new OutboxSerializerRegistry();
  serializer.register("Orders.OrderPlacedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Orders.OrderPlacedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    orderId: String(raw["orderId"]),
    orderNumber: String(raw["orderNumber"]),
    customerId: String(raw["customerId"]),
    customerName: String(raw["customerName"]),
    customerEmail: String(raw["customerEmail"]),
    shippingStreet: String(raw["shippingStreet"]),
    shippingCity: String(raw["shippingCity"]),
    shippingCountry: String(raw["shippingCountry"]),
    shippingPostalCode: String(raw["shippingPostalCode"]),
    items: ((raw["items"] as OrderLineSnapshot[] | undefined) ?? []).map((i) => ({
      productId: String(i.productId),
      sku: String(i.sku),
      productName: String(i.productName),
      quantity: Number(i.quantity),
      unitPrice: Number(i.unitPrice),
    })),
  }));
  serializer.register("Orders.OrderCancelledDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Orders.OrderCancelledDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    orderId: String(raw["orderId"]),
    orderNumber: String(raw["orderNumber"]),
    reason: String(raw["reason"]),
  }));
  return serializer;
}

export function registerOrdersInboxSubscriptions(deps: {
  pool: PgPool;
  schemaName: string;
  subscriptions: EventBusSubscriptions;
  upsertCustomerHandler: UpsertCustomerCommandHandler;
  confirmOrderStockHandler: ConfirmOrderStockCommandHandler;
  rejectOrderStockHandler: RejectOrderStockCommandHandler;
  markOrderShippedHandler: MarkOrderShippedCommandHandler;
  markOrderDeliveredHandler: MarkOrderDeliveredCommandHandler;
  markOrderFulfilmentStartedHandler: MarkOrderFulfilmentStartedCommandHandler;
}): void {
  subscribeIdempotent<UserRegisteredIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "UserRegisteredIntegrationEvent",
    name: "orders.user-registered",
    handler: createOrdersUserRegisteredIntegrationEventHandler(deps.upsertCustomerHandler),
  });

  subscribeIdempotent<UserProfileUpdatedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "UserProfileUpdatedIntegrationEvent",
    name: "orders.user-profile-updated",
    handler: createOrdersUserProfileUpdatedIntegrationEventHandler(deps.upsertCustomerHandler),
  });

  subscribeIdempotent<OrderStockReservedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "OrderStockReservedIntegrationEvent",
    name: "orders.order-stock-reserved",
    handler: createOrdersOrderStockReservedIntegrationEventHandler(
        deps.confirmOrderStockHandler,
      ),
  });

  subscribeIdempotent<OrderStockRejectedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "OrderStockRejectedIntegrationEvent",
    name: "orders.order-stock-rejected",
    handler: createOrdersOrderStockRejectedIntegrationEventHandler(
        deps.rejectOrderStockHandler,
      ),
  });

  subscribeIdempotent<ShipmentDispatchedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "ShipmentDispatchedIntegrationEvent",
    name: "orders.shipment-dispatched",
    handler: createOrdersShipmentDispatchedIntegrationEventHandler(
        deps.markOrderShippedHandler,
      ),
  });

  subscribeIdempotent<ShipmentFulfilmentStartedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "ShipmentFulfilmentStartedIntegrationEvent",
    name: "orders.shipment-fulfilment-started",
    handler: createShipmentFulfilmentStartedIntegrationEventHandler(deps.markOrderFulfilmentStartedHandler),
  });

  subscribeIdempotent<ShipmentDeliveredIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "ShipmentDeliveredIntegrationEvent",
    name: "orders.shipment-delivered",
    handler: createOrdersShipmentDeliveredIntegrationEventHandler(
        deps.markOrderDeliveredHandler,
      ),
  });
}

export interface OrdersEndpointsDeps {
  readonly placeOrderHandler: PlaceOrderCommandHandler;
  readonly getOrdersHandler: GetOrdersQueryHandler;
  readonly getOrderByIdHandler: GetOrderByIdQueryHandler;
  readonly getOrdersOverviewHandler: GetOrdersOverviewQueryHandler;
  readonly cancelOrderHandler: CancelOrderCommandHandler;
}

export function createOrdersRouter(deps: OrdersEndpointsDeps): Hono<AppHttpEnv> {
  const router = new Hono<AppHttpEnv>();

  registerPlaceOrderEndpoint(router, deps);
  registerGetOrdersEndpoint(router, deps);
  registerGetOrdersOverviewEndpoint(router, deps);
  registerGetOrderByIdEndpoint(router, deps);
  registerCancelOrderEndpoint(router, deps);

  return router;
}
