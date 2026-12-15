//! Inventory module root: module state, HTTP routes, event subscriptions and outbox wiring.
//! The API crate may only use this root and `contracts`.

pub mod contracts;
pub mod database;
pub mod domain;
pub mod features;

use crate::catalog::contracts::ProductDiscontinuedIntegrationEvent;
use crate::catalog::contracts::ProductPublishedIntegrationEvent;
use crate::inventory::domain::LowStockDetectedDomainEvent;
use crate::inventory::domain::OrderStockRejectedDomainEvent;
use crate::inventory::domain::OrderStockReservedDomainEvent;
use crate::orders::contracts::OrderCancelledIntegrationEvent;
use crate::orders::contracts::OrderPlacedIntegrationEvent;
use crate::shipments::contracts::ShipmentDispatchedIntegrationEvent;
use database::SCHEMA;
use database::{lock_order_and_track_cancellation, InventoryDb};
use features::adjust_stock::adjust_stock;
use features::adjust_stock::LowStockDetectedDomainEventHandler;
use features::cancel_purchase_order::cancel_purchase_order;
use features::commit_dispatched_stock::ShipmentDispatchedIntegrationEventHandler;
use features::demo_opening_stock::DemoOpeningStock;
use features::get_purchase_orders::get_purchase_orders;
use features::get_stock_by_product::get_stock_by_product;
use features::get_stock_items::get_stock_items;
use features::get_stock_movements::get_stock_movements;
use features::mark_stock_discontinued::ProductDiscontinuedIntegrationEventHandler;
use features::open_purchase_order::open_purchase_order;
use features::provision_stock_item::ProductPublishedIntegrationEventHandler;
use features::receive_purchase_order::receive_purchase_order;
use features::release_order_stock::OrderCancelledIntegrationEventHandler;
use features::reserve_order_stock::OrderPlacedIntegrationEventHandler;
use features::reserve_order_stock::OrderStockRejectedDomainEventHandler;
use features::reserve_order_stock::OrderStockReservedDomainEventHandler;
use features::restock_item::restock_item;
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

/// Everything the inventory handlers need, shared by endpoints, inbox consumers and the outbox.
pub struct InventoryModule {
    pub db: InventoryDb,
    pub pool: PgPool,
    pub clock: Clock,
    pub event_bus: Arc<dyn EventBus>,
    opening_stock: DemoOpeningStock,
    outbox: OnceLock<Arc<OutboxProcessor>>,
}

fn lock_failed(error: String) -> AppError {
    AppError::failure("Inventory.OrderLock", error)
}

impl InventoryModule {
    /// Gives the demo catalog its opening warehouse count when it is published.
    pub fn enable_demo_opening_stock(&self) {
        self.opening_stock.enable();
    }

    pub fn new(ctx: &ModuleContext) -> Arc<Self> {
        let wakeup = OutboxWakeupSignal::new();
        let module = Arc::new(Self {
            db: InventoryDb {
                pool: ctx.pool.clone(),
                wakeup: wakeup.clone(),
            },
            pool: ctx.pool.clone(),
            clock: ctx.clock,
            event_bus: Arc::clone(&ctx.event_bus),
            opening_stock: DemoOpeningStock::default(),
            outbox: OnceLock::new(),
        });
        module.subscribe(ctx, &wakeup);

        let mut routes = OutboxRoutes::default();
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            OrderStockReservedDomainEvent::EVENT_TYPE,
            "OrderStockReservedDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move {
                    OrderStockReservedDomainEventHandler::handle(bus.as_ref(), id, at, ev).await
                }
            },
        );
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            OrderStockRejectedDomainEvent::EVENT_TYPE,
            "OrderStockRejectedDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move {
                    OrderStockRejectedDomainEventHandler::handle(bus.as_ref(), id, at, ev).await
                }
            },
        );
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            LowStockDetectedDomainEvent::EVENT_TYPE,
            "LowStockDetectedDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move { LowStockDetectedDomainEventHandler::handle(bus.as_ref(), id, at, ev).await }
            },
        );
        let _ = module.outbox.set(Arc::new(OutboxProcessor::new(
            ctx.pool.clone(),
            SCHEMA,
            "InventoryDbContext",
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
            "inventory.product-published",
            "ProductPublishedIntegrationEventHandler",
            move |event: ProductPublishedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    ProductPublishedIntegrationEventHandler::handle(
                        &m.db,
                        &m.clock,
                        &m.opening_stock,
                        event,
                    )
                    .await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "inventory.product-discontinued",
            "ProductDiscontinuedIntegrationEventHandler",
            move |event: ProductDiscontinuedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    ProductDiscontinuedIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "inventory.order-placed",
            "OrderPlacedIntegrationEventHandler",
            move |event: OrderPlacedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    // A cancellation that committed first wins over a late placement.
                    if lock_order_and_track_cancellation(event.order_id, false)
                        .await
                        .map_err(lock_failed)?
                    {
                        return Ok(());
                    }
                    OrderPlacedIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "inventory.order-cancelled",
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
        let m = Arc::clone(self);
        inbox.subscribe(
            subs,
            "inventory.shipment-dispatched",
            "ShipmentDispatchedIntegrationEventHandler",
            move |event: ShipmentDispatchedIntegrationEvent| {
                let m = Arc::clone(&m);
                async move {
                    // Same per-order lock as reserve and release, so a cancellation and a dispatch
                    // never interleave.
                    lock_order_and_track_cancellation(event.order_id, false)
                        .await
                        .map_err(lock_failed)?;
                    ShipmentDispatchedIntegrationEventHandler::handle(&m.db, &m.clock, event).await
                }
            },
        );
    }

    pub fn router(self: &Arc<Self>) -> ApiRouter {
        ApiRouter::new()
            .get("/api/inventory/purchase-orders", get_purchase_orders)
            .post("/api/inventory/purchase-orders", open_purchase_order)
            .post(
                "/api/inventory/purchase-orders/{id}/receive",
                receive_purchase_order,
            )
            .post(
                "/api/inventory/purchase-orders/{id}/cancel",
                cancel_purchase_order,
            )
            .get("/api/inventory/stock", get_stock_items)
            .get("/api/inventory/stock/{productId}", get_stock_by_product)
            .post("/api/inventory/stock/{productId}/restock", restock_item)
            .put("/api/inventory/stock/{productId}/adjust", adjust_stock)
            .get("/api/inventory/movements", get_stock_movements)
            .with_state(Arc::clone(self))
    }

    pub fn outbox(&self) -> Arc<OutboxProcessor> {
        Arc::clone(self.outbox.get().expect("outbox is built in new()"))
    }

    pub fn schema_descriptor() -> RegisteredModuleSchema {
        RegisteredModuleSchema {
            module_name: "Inventory".into(),
            schema_name: SCHEMA.into(),
            db_context: "InventoryDbContext".into(),
        }
    }
}

pub use database::migrate_inventory_schema;
