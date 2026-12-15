//! Shipments module root: module state, HTTP routes, event subscriptions and outbox wiring.
//! The API crate may only use this root and `contracts`.

pub mod contracts;
pub mod database;
pub mod domain;
pub mod features;

use crate::inventory::contracts::OrderStockReservedIntegrationEvent;
use crate::orders::contracts::OrderCancelledIntegrationEvent;
use database::SCHEMA;
use database::{lock_order_and_track_cancellation, ShipmentsDb};
use domain::{
    ShipmentDeliveredDomainEvent, ShipmentDispatchedDomainEvent,
    ShipmentFulfilmentStartedDomainEvent,
};
use features::cancel_shipment_by_order::OrderCancelledIntegrationEventHandler;
use features::confirm_shipment_delivery::{confirm_delivery, ShipmentDeliveredDomainEventHandler};
use features::create_shipment_for_order::OrderStockReservedIntegrationEventHandler;
use features::dispatch_shipment::{dispatch_shipment, ShipmentDispatchedDomainEventHandler};
use features::get_shipment_by_id::get_shipment_by_id;
use features::get_shipments::get_shipments;
use features::mark_shipment_packed::mark_packed;
use features::start_shipment_picking::{
    start_picking, ShipmentFulfilmentStartedDomainEventHandler,
};
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::database::RegisteredModuleSchema;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::event_bus::EventBus;
use modular_monolith_common::inbox::Inbox;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::module::ModuleContext;
use modular_monolith_common::outbox::OutboxProcessor;
use modular_monolith_common::outbox::OutboxRoutes;
use modular_monolith_common::web::ApiRouter;
use sqlx::PgPool;
use std::sync::Arc;
use std::sync::OnceLock;

pub use database::migrate_shipments_schema;

/// Everything the shipments handlers need, shared by endpoints, inbox consumers and the outbox.
pub struct ShipmentsModule {
    pub db: ShipmentsDb,
    pub pool: PgPool,
    pub clock: Clock,
    pub event_bus: Arc<dyn EventBus>,
    outbox: OnceLock<Arc<OutboxProcessor>>,
}

fn lock_failed(error: String) -> AppError {
    AppError::failure("Shipments.OrderLock", error)
}

impl ShipmentsModule {
    pub fn new(ctx: &ModuleContext) -> Arc<Self> {
        let wakeup = OutboxWakeupSignal::new();
        let module = Arc::new(Self {
            db: ShipmentsDb {
                pool: ctx.pool.clone(),
                wakeup: wakeup.clone(),
            },
            pool: ctx.pool.clone(),
            clock: ctx.clock,
            event_bus: Arc::clone(&ctx.event_bus),
            outbox: OnceLock::new(),
        });
        module.subscribe(ctx, &wakeup);

        let mut routes = OutboxRoutes::default();
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            ShipmentDispatchedDomainEvent::EVENT_TYPE,
            "ShipmentDispatchedDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move {
                    ShipmentDispatchedDomainEventHandler::handle(bus.as_ref(), id, at, ev).await
                }
            },
        );
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            ShipmentDeliveredDomainEvent::EVENT_TYPE,
            "ShipmentDeliveredDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move {
                    ShipmentDeliveredDomainEventHandler::handle(bus.as_ref(), id, at, ev).await
                }
            },
        );
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            ShipmentFulfilmentStartedDomainEvent::EVENT_TYPE,
            "ShipmentFulfilmentStartedDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move {
                    ShipmentFulfilmentStartedDomainEventHandler::handle(bus.as_ref(), id, at, ev)
                        .await
                }
            },
        );
        let _ = module.outbox.set(Arc::new(OutboxProcessor::new(
            ctx.pool.clone(),
            SCHEMA,
            "ShipmentsDbContext",
            routes,
            wakeup,
            ctx.outbox_options,
            ctx.span_sink.clone(),
        )));
        module
    }

    fn subscribe(self: &Arc<Self>, ctx: &ModuleContext, wakeup: &OutboxWakeupSignal) {
        let inbox = Inbox::new(
            ctx.pool.clone(),
            SCHEMA,
            wakeup.clone(),
            ctx.span_sink.clone(),
        );
        let subs = ctx.subscriptions.as_ref();

        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "shipments.order-stock-reserved",
            "OrderStockReservedIntegrationEventHandler",
            move |event: OrderStockReservedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    // A late reservation never creates a shipment for an order that was already cancelled.
                    if lock_order_and_track_cancellation(event.order_id, false)
                        .await
                        .map_err(lock_failed)?
                    {
                        return Ok(());
                    }
                    OrderStockReservedIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "shipments.order-cancelled",
            "OrderCancelledIntegrationEventHandler",
            move |event: OrderCancelledIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    lock_order_and_track_cancellation(event.order_id, true)
                        .await
                        .map_err(lock_failed)?;
                    OrderCancelledIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
    }

    pub fn router(self: &Arc<Self>) -> ApiRouter {
        ApiRouter::new()
            .get("/api/shipments", get_shipments)
            .get("/api/shipments/{id}", get_shipment_by_id)
            .post("/api/shipments/{id}/start-picking", start_picking)
            .post("/api/shipments/{id}/pack", mark_packed)
            .post("/api/shipments/{id}/dispatch", dispatch_shipment)
            .post("/api/shipments/{id}/deliver", confirm_delivery)
            .with_state(Arc::clone(self))
    }

    pub fn outbox(&self) -> Arc<OutboxProcessor> {
        Arc::clone(self.outbox.get().expect("outbox is built in new()"))
    }

    pub fn schema_descriptor() -> RegisteredModuleSchema {
        RegisteredModuleSchema {
            module_name: "Shipments".into(),
            schema_name: SCHEMA.into(),
            db_context: "ShipmentsDbContext".into(),
        }
    }
}
