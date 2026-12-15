import { ShipmentsDb } from "./database/shipments-db.js";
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
import { CancelShipmentByOrderCommandHandler, createShipmentsOrderCancelledIntegrationEventHandler } from "./features/cancel-shipment-by-order.js";
import { ConfirmShipmentDeliveryCommandHandler, createShipmentDeliveredDomainEventHandler, registerConfirmShipmentDeliveryEndpoint } from "./features/confirm-shipment-delivery.js";
import { CreateShipmentForOrderCommandHandler, createShipmentsOrderStockReservedIntegrationEventHandler } from "./features/create-shipment-for-order.js";
import { DispatchShipmentCommandHandler, createShipmentDispatchedDomainEventHandler, registerDispatchShipmentEndpoint } from "./features/dispatch-shipment.js";
import { GetShipmentByIdQueryHandler, registerGetShipmentByIdEndpoint } from "./features/get-shipment-by-id.js";
import { GetShipmentsQueryHandler, registerGetShipmentsEndpoint } from "./features/get-shipments.js";
import { MarkShipmentPackedCommandHandler, registerMarkShipmentPackedEndpoint } from "./features/mark-shipment-packed.js";
import { createShipmentFulfilmentStartedDomainEventHandler, StartShipmentPickingCommandHandler, registerStartShipmentPickingEndpoint } from "./features/start-shipment-picking.js";
import type { ShipmentDeliveredDomainEvent, ShipmentDispatchedDomainEvent, ShipmentFulfilmentStartedDomainEvent } from "./domain/index.js";
import { migrateShipmentsModule } from "./database/migrations.js";
import { SHIPMENTS_SCHEMA } from "./database/schema.js";

import type { OrderStockReservedIntegrationEvent } from "../inventory/contracts/index.js";
import type { OrderCancelledIntegrationEvent } from "../orders/contracts/index.js";

export { SHIPMENTS_SCHEMA, migrateShipmentsModule };

export interface ShipmentsModuleRegistration {
  readonly router: Hono<AppHttpEnv>;
  readonly outboxProcessor: ModuleOutboxProcessor;
}

export function registerShipmentsModule(deps: {
  pool: PgPool;
  dbQuery: DbQueryExecutor;
  eventBus: IEventBus;
  subscriptions: EventBusSubscriptions;
  clock: Clock;
  schemaRegistry: ModuleSchemaRegistry;
  outboxActivityTracker: OutboxActivityTracker;
  outboxOptions: OutboxOptions;
}): ShipmentsModuleRegistration {
  deps.schemaRegistry.register({
    moduleName: "Shipments",
    schemaName: SHIPMENTS_SCHEMA,
    dbContext: "ShipmentsDbContext",
  });

  const wakeupSignal = new OutboxWakeupSignal();
  const db = new ShipmentsDb(deps.pool, wakeupSignal);

  const createShipmentForOrderHandler = new CreateShipmentForOrderCommandHandler({
    db,
    clock: deps.clock,
  });
  const startPickingHandler = new StartShipmentPickingCommandHandler({
    db,
    clock: deps.clock,
  });
  const markPackedHandler = new MarkShipmentPackedCommandHandler({
    db,
    clock: deps.clock,
  });
  const dispatchHandler = new DispatchShipmentCommandHandler({
    db,
    clock: deps.clock,
  });
  const confirmDeliveryHandler = new ConfirmShipmentDeliveryCommandHandler({
    db,
    clock: deps.clock,
  });
  const cancelShipmentByOrderHandler = new CancelShipmentByOrderCommandHandler({
    db,
    clock: deps.clock,
  });

  const getShipmentsHandler = new GetShipmentsQueryHandler(deps.dbQuery);
  const getShipmentByIdHandler = new GetShipmentByIdQueryHandler(deps.dbQuery);

  const serializer = createShipmentsOutboxSerializer();

  const domainHandlers: readonly DomainEventHandler[] = [
    createShipmentDispatchedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<ShipmentDispatchedDomainEvent> as DomainEventHandler,
    createShipmentDeliveredDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<ShipmentDeliveredDomainEvent> as DomainEventHandler,
    createShipmentFulfilmentStartedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<ShipmentFulfilmentStartedDomainEvent> as DomainEventHandler,
  ];

  const outboxProcessor = new ModuleOutboxProcessor({
    pool: deps.pool,
    schemaName: SHIPMENTS_SCHEMA,
    contextName: "ShipmentsDbContext",
    signal: wakeupSignal,
    serializer,
    activityTracker: deps.outboxActivityTracker,
    handlers: domainHandlers,
    options: deps.outboxOptions,
  });

  registerShipmentsInboxSubscriptions({
    pool: deps.pool,
    schemaName: SHIPMENTS_SCHEMA,
    subscriptions: deps.subscriptions,
    createShipmentForOrderHandler,
    cancelShipmentByOrderHandler,
  });

  const router = createShipmentsRouter({
    getShipmentsHandler,
    getShipmentByIdHandler,
    startPickingHandler,
    markPackedHandler,
    dispatchHandler,
    confirmDeliveryHandler,
  });

  return {
    router,
    outboxProcessor,
  };
}

export function createShipmentsOutboxSerializer(): OutboxSerializerRegistry {
  const serializer = new OutboxSerializerRegistry();
  serializer.register("Shipments.ShipmentDispatchedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Shipments.ShipmentDispatchedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    shipmentId: String(raw["shipmentId"]),
    shipmentNumber: String(raw["shipmentNumber"]),
    orderId: String(raw["orderId"]),
    carrier: String(raw["carrier"]),
    trackingCode: String(raw["trackingCode"]),
  }));
  serializer.register("Shipments.ShipmentDeliveredDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Shipments.ShipmentDeliveredDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    shipmentId: String(raw["shipmentId"]),
    shipmentNumber: String(raw["shipmentNumber"]),
    orderId: String(raw["orderId"]),
    deliveredAtUtc: new Date(String(raw["deliveredAtUtc"])),
  }));
  serializer.register("Shipments.ShipmentFulfilmentStartedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Shipments.ShipmentFulfilmentStartedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    shipmentId: String(raw["shipmentId"]),
    shipmentNumber: String(raw["shipmentNumber"]),
    orderId: String(raw["orderId"]),
  }));
  return serializer;
}

export function registerShipmentsInboxSubscriptions(deps: {
  pool: PgPool;
  schemaName: string;
  subscriptions: EventBusSubscriptions;
  createShipmentForOrderHandler: CreateShipmentForOrderCommandHandler;
  cancelShipmentByOrderHandler: CancelShipmentByOrderCommandHandler;
}): void {
  subscribeIdempotent<OrderStockReservedIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "OrderStockReservedIntegrationEvent",
    name: "shipments.order-stock-reserved",
    handler: createShipmentsOrderStockReservedIntegrationEventHandler(
        deps.createShipmentForOrderHandler,
      ),
  });

  subscribeIdempotent<OrderCancelledIntegrationEvent>(deps.subscriptions, {
    pool: deps.pool,
    schemaName: deps.schemaName,
    eventTypeName: "OrderCancelledIntegrationEvent",
    name: "shipments.order-cancelled",
    handler: createShipmentsOrderCancelledIntegrationEventHandler(
        deps.cancelShipmentByOrderHandler,
      ),
  });
}

export interface ShipmentsEndpointsDeps {
  readonly getShipmentsHandler: GetShipmentsQueryHandler;
  readonly getShipmentByIdHandler: GetShipmentByIdQueryHandler;
  readonly startPickingHandler: StartShipmentPickingCommandHandler;
  readonly markPackedHandler: MarkShipmentPackedCommandHandler;
  readonly dispatchHandler: DispatchShipmentCommandHandler;
  readonly confirmDeliveryHandler: ConfirmShipmentDeliveryCommandHandler;
}

export function createShipmentsRouter(deps: ShipmentsEndpointsDeps): Hono<AppHttpEnv> {
  const router = new Hono<AppHttpEnv>();

  registerGetShipmentsEndpoint(router, deps);
  registerGetShipmentByIdEndpoint(router, deps);
  registerStartShipmentPickingEndpoint(router, deps);
  registerMarkShipmentPackedEndpoint(router, deps);
  registerDispatchShipmentEndpoint(router, deps);
  registerConfirmShipmentDeliveryEndpoint(router, deps);

  return router;
}
