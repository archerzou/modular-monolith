//! Catalog module root: module state, HTTP routes, event subscriptions and outbox wiring.
//! The API crate may only use this root and `contracts`.

pub mod contracts;
pub mod database;
pub mod domain;
pub mod features;

use crate::catalog::contracts::CatalogPublicApi;
use crate::catalog::domain::ProductDiscontinuedDomainEvent;
use crate::catalog::domain::ProductPriceUpdatedDomainEvent;
use crate::catalog::domain::ProductPublishedDomainEvent;
use database::CatalogDb;
use database::SCHEMA;
use features::catalog_public_api::CatalogPublicApiImpl;
use features::create_category::create_category;
use features::create_product::create_product;
use features::discontinue_product::discontinue_product;
use features::discontinue_product::ProductDiscontinuedDomainEventHandler;
use features::get_categories::get_categories;
use features::get_product_by_id::get_product_by_id;
use features::publish_product::publish_product;
use features::publish_product::ProductPublishedDomainEventHandler;
use features::search_products::search_products;
use features::update_product_details::update_product_details;
use features::update_product_price::update_product_price;
use features::update_product_price::ProductPriceUpdatedDomainEventHandler;
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::database::RegisteredModuleSchema;
use modular_monolith_common::event_bus::EventBus;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::module::ModuleContext;
use modular_monolith_common::outbox::OutboxProcessor;
use modular_monolith_common::outbox::OutboxRoutes;
use modular_monolith_common::web::ApiRouter;
use sqlx::PgPool;
use std::sync::Arc;
use std::sync::OnceLock;

/// Everything the catalog handlers need, shared by endpoints and the outbox.
pub struct CatalogModule {
    pub db: CatalogDb,
    pub pool: PgPool,
    pub clock: Clock,
    pub event_bus: Arc<dyn EventBus>,
    /// The synchronous read-only contract other modules (Orders) use for product snapshots.
    pub public_api: Arc<dyn CatalogPublicApi>,
    outbox: OnceLock<Arc<OutboxProcessor>>,
}

impl CatalogModule {
    pub fn new(ctx: &ModuleContext) -> Arc<Self> {
        let wakeup = OutboxWakeupSignal::new();
        let module = Arc::new(Self {
            public_api: Arc::new(CatalogPublicApiImpl {
                pool: ctx.pool.clone(),
            }),
            db: CatalogDb {
                pool: ctx.pool.clone(),
                wakeup: wakeup.clone(),
            },
            pool: ctx.pool.clone(),
            clock: ctx.clock,
            event_bus: Arc::clone(&ctx.event_bus),
            outbox: OnceLock::new(),
        });

        let mut routes = OutboxRoutes::default();
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            ProductPublishedDomainEvent::EVENT_TYPE,
            "ProductPublishedDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move { ProductPublishedDomainEventHandler::handle(bus.as_ref(), id, at, ev).await }
            },
        );
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            ProductPriceUpdatedDomainEvent::EVENT_TYPE,
            "ProductPriceUpdatedDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move {
                    ProductPriceUpdatedDomainEventHandler::handle(bus.as_ref(), id, at, ev).await
                }
            },
        );
        let bus = Arc::clone(&module.event_bus);
        routes.on(
            ProductDiscontinuedDomainEvent::EVENT_TYPE,
            "ProductDiscontinuedDomainEventHandler",
            move |id, at, ev| {
                let bus = Arc::clone(&bus);
                async move {
                    ProductDiscontinuedDomainEventHandler::handle(bus.as_ref(), id, at, ev).await
                }
            },
        );
        let _ = module.outbox.set(Arc::new(OutboxProcessor::new(
            ctx.pool.clone(),
            SCHEMA,
            "CatalogDbContext",
            routes,
            wakeup,
            ctx.outbox_options,
            ctx.span_sink.clone(),
        )));
        module
    }

    pub fn router(self: &Arc<Self>) -> ApiRouter {
        ApiRouter::new()
            .get("/api/catalog/categories", get_categories)
            .post("/api/catalog/categories", create_category)
            .get("/api/catalog/products", search_products)
            .post("/api/catalog/products", create_product)
            .get("/api/catalog/products/{id}", get_product_by_id)
            .put("/api/catalog/products/{id}", update_product_details)
            .post("/api/catalog/products/{id}/publish", publish_product)
            .put("/api/catalog/products/{id}/price", update_product_price)
            .post(
                "/api/catalog/products/{id}/discontinue",
                discontinue_product,
            )
            .with_state(Arc::clone(self))
    }

    pub fn outbox(&self) -> Arc<OutboxProcessor> {
        Arc::clone(self.outbox.get().expect("outbox is built in new()"))
    }

    pub fn schema_descriptor() -> RegisteredModuleSchema {
        RegisteredModuleSchema {
            module_name: "Catalog".into(),
            schema_name: SCHEMA.into(),
            db_context: "CatalogDbContext".into(),
        }
    }
}

pub use database::migrate_catalog_schema;
mod seed;
