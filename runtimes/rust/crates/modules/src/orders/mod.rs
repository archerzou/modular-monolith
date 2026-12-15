//! Orders module root: module state, HTTP routes, event subscriptions and outbox wiring.
//! The API crate may only use this root and `contracts`.

pub mod contracts;
pub mod database;
pub mod domain;
pub mod features;

use crate::catalog::contracts::CatalogPublicApi;
use crate::inventory::contracts::OrderStockRejectedIntegrationEvent;
use crate::inventory::contracts::OrderStockReservedIntegrationEvent;
use crate::orders::domain::OrderCancelledDomainEvent;
use crate::orders::domain::OrderPlacedDomainEvent;
use crate::shipments::contracts::ShipmentDeliveredIntegrationEvent;
use crate::shipments::contracts::ShipmentDispatchedIntegrationEvent;
use crate::shipments::contracts::ShipmentFulfilmentStartedIntegrationEvent;
use crate::users::contracts::UserProfileUpdatedIntegrationEvent;
use crate::users::contracts::UserRegisteredIntegrationEvent;
use database::OrdersDb;
use database::SCHEMA;
use features::cancel_order::cancel_order;
use features::cancel_order::OrderCancelledDomainEventHandler;
use features::confirm_order_stock::OrderStockReservedIntegrationEventHandler;
use features::get_order_by_id::get_order_by_id;
use features::get_orders::get_orders;
use features::get_orders_overview::get_orders_overview;
use features::mark_order_delivered::ShipmentDeliveredIntegrationEventHandler;
use features::mark_order_fulfilment_started::ShipmentFulfilmentStartedIntegrationEventHandler;
use features::mark_order_shipped::ShipmentDispatchedIntegrationEventHandler;
use features::place_order::place_order;
use features::place_order::OrderPlacedDomainEventHandler;
use features::reject_order_stock::OrderStockRejectedIntegrationEventHandler;
use features::update_customer_profile::UserProfileUpdatedIntegrationEventHandler;
use features::upsert_customer::UserRegisteredIntegrationEventHandler;
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::database::RegisteredModuleSchema;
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

pub use database::migrate_orders_schema;

/// Everything the orders handlers need, shared by endpoints, inbox consumers and the outbox.
pub struct OrdersModule {
    pub db: OrdersDb,
    pub pool: PgPool,
    pub clock: Clock,
    pub event_bus: Arc<dyn EventBus>,
    pub catalog_public_api: Arc<dyn CatalogPublicApi>,
    outbox: OnceLock<Arc<OutboxProcessor>>,
}

impl OrdersModule {
    pub fn new(ctx: &ModuleContext, catalog_public_api: Arc<dyn CatalogPublicApi>) -> Arc<Self> {
        let wakeup = OutboxWakeupSignal::new();
        let module = Arc::new(Self {
            db: OrdersDb {
                pool: ctx.pool.clone(),
                wakeup: wakeup.clone(),
            },
            pool: ctx.pool.clone(),
            clock: ctx.clock,
            event_bus: Arc::clone(&ctx.event_bus),
            catalog_public_api,
            outbox: OnceLock::new(),
        });
        module.subscribe(ctx, &wakeup);

        let mut routes = OutboxRoutes::default();
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            OrderPlacedDomainEvent::EVENT_TYPE,
            "OrderPlacedDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move { OrderPlacedDomainEventHandler::handle(bus.as_ref(), id, at, ev).await }
            },
        );
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            OrderCancelledDomainEvent::EVENT_TYPE,
            "OrderCancelledDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move { OrderCancelledDomainEventHandler::handle(bus.as_ref(), id, at, ev).await }
            },
        );
        let _ = module.outbox.set(Arc::new(OutboxProcessor::new(
            ctx.pool.clone(),
            SCHEMA,
            "OrdersDbContext",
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
            "orders.user-registered",
            "UserRegisteredIntegrationEventHandler",
            move |event: UserRegisteredIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    UserRegisteredIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "orders.user-profile-updated",
            "UserProfileUpdatedIntegrationEventHandler",
            move |event: UserProfileUpdatedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    UserProfileUpdatedIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "orders.order-stock-reserved",
            "OrderStockReservedIntegrationEventHandler",
            move |event: OrderStockReservedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    OrderStockReservedIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "orders.order-stock-rejected",
            "OrderStockRejectedIntegrationEventHandler",
            move |event: OrderStockRejectedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    OrderStockRejectedIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "orders.shipment-dispatched",
            "ShipmentDispatchedIntegrationEventHandler",
            move |event: ShipmentDispatchedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    ShipmentDispatchedIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "orders.shipment-fulfilment-started",
            "ShipmentFulfilmentStartedIntegrationEventHandler",
            move |event: ShipmentFulfilmentStartedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    ShipmentFulfilmentStartedIntegrationEventHandler::handle(&m.db, &m.clock, event)
                        .await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "orders.shipment-delivered",
            "ShipmentDeliveredIntegrationEventHandler",
            move |event: ShipmentDeliveredIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    ShipmentDeliveredIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
    }

    pub fn router(self: &Arc<Self>) -> ApiRouter {
        ApiRouter::new()
            .get("/api/orders", get_orders)
            .post("/api/orders", place_order)
            .get("/api/orders/overview", get_orders_overview)
            .get("/api/orders/{id}", get_order_by_id)
            .post("/api/orders/{id}/cancel", cancel_order)
            .with_state(Arc::clone(self))
    }

    pub fn outbox(&self) -> Arc<OutboxProcessor> {
        Arc::clone(self.outbox.get().expect("outbox is built in new()"))
    }

    pub fn schema_descriptor() -> RegisteredModuleSchema {
        RegisteredModuleSchema {
            module_name: "Orders".into(),
            schema_name: SCHEMA.into(),
            db_context: "OrdersDbContext".into(),
        }
    }
}
