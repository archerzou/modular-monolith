//! Composition root: builds the event bus and modules, wires the HTTP pipeline and background work.

mod config;
mod middleware;
mod seed;
mod system;

use std::sync::Arc;
use std::time::Duration;

use axum::http::{HeaderValue, Method, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use modular_monolith_common::auth::AuthConfig;
use modular_monolith_common::auth::InMemoryCache;
use modular_monolith_common::auth::OidcJwtVerifier;
use modular_monolith_common::database::create_pg_pool;
use modular_monolith_common::database::verify_zero_public_schema_tables;
use modular_monolith_common::event_bus::create_event_bus;
use modular_monolith_common::event_bus::EventBus;
use modular_monolith_common::event_bus::EventBusDiagnostics;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::module::ModuleContext;
use modular_monolith_common::outbox::effective_workers;
use modular_monolith_common::outbox::OutboxOptions;
use modular_monolith_common::outbox::OutboxProcessor;
use modular_monolith_common::telemetry::SpanSink;
use modular_monolith_common::web::openapi_document;
use modular_monolith_common::web::routing_problem;
use modular_monolith_common::web::FixedWindowRateLimiter;
use modular_monolith_modules::catalog::migrate_catalog_schema;
use modular_monolith_modules::catalog::CatalogModule;
use modular_monolith_modules::inventory::migrate_inventory_schema;
use modular_monolith_modules::inventory::InventoryModule;
use modular_monolith_modules::orders::migrate_orders_schema;
use modular_monolith_modules::orders::OrdersModule;
use modular_monolith_modules::shipments::migrate_shipments_schema;
use modular_monolith_modules::shipments::ShipmentsModule;
use modular_monolith_modules::users::migrate_users_schema;
use modular_monolith_modules::users::UsersModule;
use modular_monolith_modules::users::UsersPermissionService;
use sqlx::PgPool;
use tokio::task::JoinHandle;
use tower_http::cors::{Any, CorsLayer};

pub use config::AppConfig;
pub use seed::{DemoPersonaDescriptor, DEMO_PERSONAS};

/// Modules with an outbox. Their workers share the one connection pool.
const OUTBOX_MODULE_COUNT: usize = 5;

pub struct ModularMonolithApp {
    pub router: Router,
    pub pool: PgPool,
    pub auth_config: AuthConfig,
    pub bus_diagnostics: Arc<EventBusDiagnostics>,
    pub event_bus: Arc<dyn EventBus>,
    pub outboxes: Vec<Arc<OutboxProcessor>>,
    pub users: Arc<UsersModule>,
    pub catalog: Arc<CatalogModule>,
    pub inventory: Arc<InventoryModule>,
    pub orders: Arc<OrdersModule>,
    pub shipments: Arc<ShipmentsModule>,
    pub permission_service: Arc<UsersPermissionService>,
    pub cache: Arc<InMemoryCache>,
    background_handles: Vec<JoinHandle<()>>,
}

impl ModularMonolithApp {
    /// True while any module outbox is dispatching a batch.
    pub fn outbox_busy(&self) -> bool {
        self.outboxes.iter().any(|o| o.is_busy())
    }

    pub fn abort_background_tasks(&self) {
        for handle in &self.background_handles {
            handle.abort();
        }
    }

    /// Stops the outbox loops and the event bus (closing RabbitMQ consumers cleanly).
    pub async fn shutdown(&self) {
        self.abort_background_tasks();
        self.event_bus.stop().await;
    }
}

impl Drop for ModularMonolithApp {
    fn drop(&mut self) {
        self.abort_background_tasks();
    }
}

pub async fn build_app(
    config: AppConfig,
) -> Result<ModularMonolithApp, Box<dyn std::error::Error>> {
    let span_sink = config.otlp_endpoint.as_deref().and_then(|ep| {
        SpanSink::otlp_http(
            config.otel_service_name.clone(),
            ep,
            Duration::from_millis(config.otel_metric_export_interval_ms),
        )
    });
    build_app_with_span_sink(config, span_sink).await
}

pub async fn build_app_with_span_sink(
    config: AppConfig,
    span_sink: Option<SpanSink>,
) -> Result<ModularMonolithApp, Box<dyn std::error::Error>> {
    config.validate()?;

    tracing::info!("Connecting to PostgreSQL 18...");
    let pool = create_pg_pool(&config.database_url).await?;

    if config.apply_migrations {
        tracing::info!("Applying per-module PostgreSQL schema migrations...");
        migrate_users_schema(&pool).await?;
        migrate_catalog_schema(&pool).await?;
        migrate_inventory_schema(&pool).await?;
        migrate_orders_schema(&pool).await?;
        migrate_shipments_schema(&pool).await?;
        verify_zero_public_schema_tables(&pool).await?;
        tracing::info!("Verified strict schema-per-module isolation: 0 tables in 'public' schema.");
    }

    let pool_max_connections = pool.options().get_max_connections();
    let outbox_workers = effective_workers(
        config.outbox.workers,
        pool_max_connections,
        OUTBOX_MODULE_COUNT,
    );
    if outbox_workers != config.outbox.workers {
        tracing::info!(
            configured = config.outbox.workers,
            effective = outbox_workers,
            pool_max_connections,
            "Outbox workers per module are limited by the connection pool"
        );
    }

    let runtime = create_event_bus(config.event_bus.clone(), span_sink.clone());
    let ctx = ModuleContext {
        pool: pool.clone(),
        clock: Clock::system(),
        event_bus: Arc::clone(&runtime.bus),
        subscriptions: Arc::clone(&runtime.subscriptions),
        span_sink: span_sink.clone(),
        outbox_options: OutboxOptions {
            workers: outbox_workers,
            ..config.outbox
        },
    };

    let cache = Arc::new(InMemoryCache::default());
    let auth_rate_limit = Arc::new(
        FixedWindowRateLimiter::new(
            config.auth_rate_limit_permits,
            Duration::from_secs(config.auth_rate_limit_window_seconds),
        )
        .with_trusted_proxies(config.trusted_proxies.clone()),
    );
    let users = UsersModule::new(
        &ctx,
        config.auth_config.clone(),
        Arc::clone(&cache),
        auth_rate_limit,
    );
    let catalog = CatalogModule::new(&ctx);
    let inventory = InventoryModule::new(&ctx);
    let orders = OrdersModule::new(&ctx, Arc::clone(&catalog.public_api));
    let shipments = ShipmentsModule::new(&ctx);
    let permission_service = users.permission_service();

    runtime.bus.start().await?;
    tracing::info!(
        "Event bus started ({} transport).",
        runtime.bus.transport_name()
    );

    let outboxes = vec![
        users.outbox(),
        catalog.outbox(),
        inventory.outbox(),
        orders.outbox(),
        shipments.outbox(),
    ];
    debug_assert_eq!(outboxes.len(), OUTBOX_MODULE_COUNT);
    let background_handles: Vec<JoinHandle<()>> = outboxes.iter().flat_map(|o| o.spawn()).collect();

    if config.seed_demo_data {
        inventory.enable_demo_opening_stock();
        seed::seed_demo_workspace(&users, &catalog, &runtime.diagnostics, &outboxes).await;
    }

    let mut modules = vec![
        CatalogModule::schema_descriptor(),
        InventoryModule::schema_descriptor(),
        OrdersModule::schema_descriptor(),
        ShipmentsModule::schema_descriptor(),
        UsersModule::schema_descriptor(),
    ];
    modules.sort_by(|a, b| a.module_name.cmp(&b.module_name));

    let api = system::system_router(system::SystemState {
        pool: pool.clone(),
        auth_config: config.auth_config.clone(),
        otlp_enabled: span_sink.is_some() && config.otlp_endpoint.is_some(),
        modules,
        diagnostics: Arc::clone(&runtime.diagnostics),
        expose_demo_personas: config.expose_demo_personas,
    })
    .merge(users.router())
    .merge(catalog.router())
    .merge(inventory.router())
    .merge(orders.router())
    .merge(shipments.router());

    let openapi = Arc::new(openapi_document(
        "Modular Monolith API (Rust runtime)",
        "1.0.0",
        &with_openapi_route(api.routes()),
    ));

    let oidc_verifier = config.auth_config.is_oidc_mode().then(|| {
        Arc::new(
            OidcJwtVerifier::new(
                config
                    .auth_config
                    .oidc_authority
                    .clone()
                    .unwrap_or_default(),
                config.auth_config.oidc_audience.clone(),
                config.auth_config.oidc_require_https_metadata,
            )
            .with_metadata_address(config.auth_config.oidc_metadata_address.clone()),
        )
    });
    let mw_state = middleware::MiddlewareState {
        auth_config: config.auth_config.clone(),
        oidc_verifier,
        cache: Arc::clone(&cache),
        permission_service: Arc::clone(&permission_service),
        span_sink,
    };

    let router = api
        .into_router()
        .route(
            "/openapi/v1.json",
            get(move || {
                let doc = Arc::clone(&openapi);
                async move { (StatusCode::OK, Json(doc.as_ref().clone())).into_response() }
            }),
        )
        .fallback(|| async { routing_problem(StatusCode::NOT_FOUND) })
        .method_not_allowed_fallback(|| async { routing_problem(StatusCode::METHOD_NOT_ALLOWED) })
        .layer(axum::middleware::from_fn_with_state(
            mw_state,
            middleware::trace_and_auth_middleware,
        ))
        .layer(build_cors_layer(&config.allowed_origins));

    Ok(ModularMonolithApp {
        router,
        pool,
        auth_config: config.auth_config,
        bus_diagnostics: runtime.diagnostics,
        event_bus: runtime.bus,
        outboxes,
        users,
        catalog,
        inventory,
        orders,
        shipments,
        permission_service,
        cache,
        background_handles,
    })
}

fn with_openapi_route(
    routes: &[modular_monolith_common::web::ApiRoute],
) -> Vec<modular_monolith_common::web::ApiRoute> {
    let mut all = routes.to_vec();
    all.push(modular_monolith_common::web::ApiRoute {
        method: "GET",
        path: "/openapi/v1.json".into(),
    });
    all
}

fn build_cors_layer(configured_origins: &[String]) -> CorsLayer {
    let mut origins: Vec<HeaderValue> = Vec::new();
    for raw in configured_origins {
        if let Ok(hv) = HeaderValue::from_str(raw) {
            origins.push(hv);
        }
    }
    if origins.is_empty() {
        for default_origin in [
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
        ] {
            if let Ok(hv) = HeaderValue::from_str(default_origin) {
                origins.push(hv);
            }
        }
    }

    CorsLayer::new()
        .allow_origin(origins)
        .allow_headers(Any)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::DELETE,
            Method::OPTIONS,
        ])
}

#[cfg(test)]
mod tests {
    use super::build_cors_layer;

    #[test]
    fn cors_layer_builds_for_custom_and_default_origins() {
        let _ = build_cors_layer(&["https://console.example.com".to_string()]);
        let _ = build_cors_layer(&[]);
    }
}
