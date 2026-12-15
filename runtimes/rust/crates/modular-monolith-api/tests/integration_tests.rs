mod fault_injection;
mod hardening;
mod projection_order;
mod supplier_receiving;

use std::collections::HashMap;
use std::env;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use chrono::Utc;
use modular_monolith_api::{build_app, AppConfig, ModularMonolithApp};
use modular_monolith_common::auth::issue_hs512_jwt;
use modular_monolith_common::auth::AuthConfig;
use modular_monolith_common::database::check_schema_health;
use modular_monolith_common::database::insert_outbox_events;
use modular_monolith_common::database::run_in_module_tx;
use modular_monolith_common::database::verify_zero_public_schema_tables;
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::DomainEventEnvelope;
use modular_monolith_common::event_bus::create_event_bus;
use modular_monolith_common::event_bus::publish_integration_event;
use modular_monolith_common::event_bus::EventBusConfig;
use modular_monolith_common::event_bus::EventBusOptions;
use modular_monolith_common::event_bus::EventBusTransport;
use modular_monolith_common::event_bus::RabbitMqOptions;
use modular_monolith_common::event_bus::RawIntegrationEvent;
use modular_monolith_common::inbox::Inbox;
use modular_monolith_common::outbox::OutboxOptions;
use modular_monolith_common::outbox::OutboxProcessor;
use modular_monolith_common::outbox::OutboxRoutes;
use modular_monolith_common::telemetry::SpanSink;
use modular_monolith_common::telemetry::W3cTraceContext;
use modular_monolith_common::web::TrustedProxies;
use modular_monolith_modules::catalog::features::create_category::CreateCategoryCommand;
use modular_monolith_modules::catalog::features::create_category::CreateCategoryHandler;
use modular_monolith_modules::catalog::features::create_product::CreateProductCommand;
use modular_monolith_modules::catalog::features::create_product::CreateProductHandler;
use modular_monolith_modules::catalog::features::update_product_details::UpdateProductDetailsCommand;
use modular_monolith_modules::catalog::features::update_product_details::UpdateProductDetailsHandler;
use modular_monolith_modules::inventory::features::commit_dispatched_stock::CommitDispatchedStockHandler;
use modular_monolith_modules::inventory::features::mark_stock_discontinued::MarkStockDiscontinuedHandler;
use modular_monolith_modules::inventory::features::provision_stock_item::ProvisionStockItemHandler;
use modular_monolith_modules::inventory::features::release_order_stock::ReleaseOrderStockHandler;
use modular_monolith_modules::inventory::features::reserve_order_stock::ReserveOrderStockCommand;
use modular_monolith_modules::inventory::features::reserve_order_stock::ReserveOrderStockHandler;
use modular_monolith_modules::inventory::features::reserve_order_stock::ReserveOrderStockLine;
use modular_monolith_modules::orders::features::confirm_order_stock::ConfirmOrderStockHandler;
use modular_monolith_modules::orders::features::mark_order_delivered::MarkOrderDeliveredHandler;
use modular_monolith_modules::orders::features::mark_order_shipped::MarkOrderShippedHandler;
use modular_monolith_modules::orders::features::place_order::PlaceOrderCommand;
use modular_monolith_modules::orders::features::place_order::PlaceOrderHandler;
use modular_monolith_modules::orders::features::place_order::PlaceOrderLineRequest;
use modular_monolith_modules::orders::features::reject_order_stock::RejectOrderStockHandler;
use modular_monolith_modules::orders::features::upsert_customer::UpsertCustomerHandler;
use modular_monolith_modules::shipments::features::cancel_shipment_by_order::CancelShipmentByOrderHandler;
use modular_monolith_modules::shipments::features::create_shipment_for_order::{
    CreateShipmentForOrderCommand, CreateShipmentForOrderHandler,
};
use modular_monolith_modules::shipments::features::dispatch_shipment::{
    DispatchShipmentCommand, DispatchShipmentHandler,
};
use modular_monolith_modules::shipments::features::start_shipment_picking::StartShipmentPickingHandler;
use modular_monolith_modules::users::contracts::UserRegisteredIntegrationEvent;
use modular_monolith_modules::users::features::get_user::GetUserHandler;
use modular_monolith_modules::users::features::register_user::RegisterUserCommand;
use modular_monolith_modules::users::features::register_user::RegisterUserHandler;
use modular_monolith_modules::users::features::update_user_profile::UpdateUserProfileCommand;
use modular_monolith_modules::users::features::update_user_profile::UpdateUserProfileHandler;
use reqwest::Client;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;
use tokio::sync::{Barrier, Semaphore};
use uuid::Uuid;

static DB_TEST_LOCK: AsyncMutex<()> = AsyncMutex::const_new(());

fn test_db_url() -> Option<String> {
    env::var("APP_TEST_DATABASE_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// `APP_TEST_EVENT_BUS=rabbitmq` runs the suite over RabbitMQ (with `APP_TEST_RABBITMQ_URL`).
fn test_event_bus_transport() -> EventBusTransport {
    EventBusTransport::parse(&env::var("APP_TEST_EVENT_BUS").unwrap_or_default())
        .expect("APP_TEST_EVENT_BUS must be in-memory or rabbitmq")
}

fn default_test_config(database_url: String) -> AppConfig {
    AppConfig {
        port: 0,
        database_url,
        apply_migrations: true,
        seed_demo_data: true,
        auth_config: AuthConfig {
            mode: "LocalJwt".into(),
            oidc_authority: None,
            oidc_audience: None,
            oidc_metadata_address: None,
            oidc_require_https_metadata: true,
            oidc_auto_provision_users: true,
            jwt_issuer: "modular-monolith-api".into(),
            jwt_audience: "modular-monolith-web".into(),
            jwt_secret_key:
                "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!"
                    .into(),
            jwt_expiration_minutes: 60,
        },
        event_bus: EventBusConfig {
            transport: test_event_bus_transport(),
            options: EventBusOptions {
                channel_capacity: 256,
                max_delivery_attempts: 2,
                initial_retry_delay_ms: 10,
                consumer_concurrency: 4,
            },
            rabbitmq: RabbitMqOptions {
                connection_string: env::var("APP_TEST_RABBITMQ_URL")
                    .unwrap_or_else(|_| RabbitMqOptions::default().connection_string),
                exchange: RabbitMqOptions::default().exchange,
            },
        },
        outbox: OutboxOptions {
            max_attempts: 10,
            retry_delay_seconds: 0,
            retention_days: 7,
            workers: 4,
        },
        auth_rate_limit_permits: 10_000,
        auth_rate_limit_window_seconds: 60,
        trusted_proxies: TrustedProxies::default(),
        otel_service_name: "ModularMonolith.IntegrationTest".into(),
        otlp_endpoint: None,
        otel_metric_export_interval_ms: 60_000,
        expose_demo_personas: true,
        allowed_origins: vec!["http://localhost:3000".into()],
        is_development: true,
    }
}

async fn reset_all_schemas(pool: &sqlx::PgPool) {
    for schema in ["shipments", "orders", "inventory", "catalog", "users"] {
        let stmt = format!("DROP SCHEMA IF EXISTS {schema} CASCADE");
        sqlx::query(sqlx::AssertSqlSafe(stmt))
            .execute(pool)
            .await
            .expect("drop schema");
    }
}

async fn spawn_http_server(router: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local addr");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (format!("http://{addr}"), handle)
}

async fn wait_for_async_drain(app: &ModularMonolithApp) {
    let start = Instant::now();
    tokio::time::sleep(Duration::from_millis(60)).await;
    while start.elapsed() < Duration::from_secs(8) {
        if !app.outbox_busy()
            && app
                .bus_diagnostics
                .wait_for_idle(Duration::from_millis(150))
                .await
        {
            // Check no pending outbox messages remain across all 5 schemas
            let mut pending_total: i64 = 0;
            for schema in ["users", "catalog", "inventory", "orders", "shipments"] {
                let sql = format!(
                    "SELECT COUNT(*) FROM {schema}.outbox_messages WHERE processed_on_utc IS NULL"
                );
                let cnt: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
                    .fetch_one(&app.pool)
                    .await
                    .unwrap_or(0);
                pending_total += cnt;
            }
            if pending_total == 0
                && !app.outbox_busy()
                && app
                    .bus_diagnostics
                    .wait_for_idle(Duration::from_millis(80))
                    .await
            {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

async fn login(client: &Client, base: &str, email: &str, password: &str) -> (String, Uuid) {
    let resp = client
        .post(format!("{base}/api/users/login"))
        .json(&json!({ "email": email, "password": password }))
        .send()
        .await
        .expect("login request");
    assert_eq!(resp.status(), StatusCode::OK, "login failed for {email}");
    let body: Value = resp.json().await.expect("login json");
    let token = body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string();
    let user_id = Uuid::parse_str(body["userId"].as_str().expect("userId")).expect("uuid");
    (token, user_id)
}

async fn poll_order_status(
    client: &Client,
    base: &str,
    token: &str,
    order_id: Uuid,
    expected_status: &str,
) -> Value {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        let resp = client
            .get(format!("{base}/api/orders/{order_id}"))
            .bearer_auth(token)
            .send()
            .await
            .expect("get order");
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value = resp.json().await.expect("order json");
        if body["status"].as_str() == Some(expected_status) {
            return body;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!("Timed out waiting for order {order_id} to reach status '{expected_status}'");
}

#[tokio::test]
async fn full_modular_monolith_e2e_lifecycle_and_sagas() {
    let Some(db_url) = test_db_url() else {
        return;
    };
    let _guard = DB_TEST_LOCK.lock().await;

    // Reset schemas cleanly before full E2E run
    let init_pool = modular_monolith_common::database::create_pg_pool(&db_url)
        .await
        .expect("connect test db");
    reset_all_schemas(&init_pool).await;
    init_pool.close().await;

    // Spin up local mock OTLP collector to exercise OtlpHttpExporter + all SpanSink branches
    let received_otlp: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let otlp_store = Arc::clone(&received_otlp);
    let otlp_router = Router::new().route(
        "/v1/traces",
        post(move |Json(payload): Json<Value>| {
            let store = Arc::clone(&otlp_store);
            async move {
                store.lock().unwrap().push(payload);
                StatusCode::OK
            }
        }),
    );
    let (otlp_base, otlp_handle) = spawn_http_server(otlp_router).await;

    let mut config = default_test_config(db_url.clone());
    config.otlp_endpoint = Some(format!("{otlp_base}/v1/traces"));
    let app = build_app(config).await.expect("build_app");
    let (base, server_handle) = spawn_http_server(app.router.clone()).await;
    let client = Client::new();

    // -----------------------------------------------------------------------
    // 1. System, Health, Readiness, OpenAPI, Architecture, Demo Personas
    // -----------------------------------------------------------------------
    let incoming_tp = W3cTraceContext::generate_root();
    let health_resp = client
        .get(format!("{base}/health"))
        .header("traceparent", incoming_tp.to_traceparent())
        .send()
        .await
        .expect("health");
    assert_eq!(health_resp.status(), StatusCode::OK);
    let resp_tp = health_resp
        .headers()
        .get("traceparent")
        .and_then(|v| v.to_str().ok())
        .expect("traceparent header");
    assert!(resp_tp.contains(&incoming_tp.trace_id));

    let ready_resp = client
        .get(format!("{base}/ready"))
        .send()
        .await
        .expect("ready");
    assert_eq!(ready_resp.status(), StatusCode::OK);
    let ready_json: Value = ready_resp.json().await.expect("ready json");
    assert_eq!(ready_json["status"], "Healthy");
    assert_eq!(ready_json["checks"].as_array().unwrap().len(), 5);

    let openapi_resp = client
        .get(format!("{base}/openapi/v1.json"))
        .send()
        .await
        .expect("openapi");
    assert_eq!(openapi_resp.status(), StatusCode::OK);
    let openapi_json: Value = openapi_resp.json().await.expect("openapi json");
    assert_eq!(openapi_json["openapi"], "3.0.3");
    // The document is generated from the mapped routes, so every endpoint is listed.
    let documented: usize = openapi_json["paths"]
        .as_object()
        .unwrap()
        .values()
        .map(|item| item.as_object().unwrap().len())
        .sum();
    assert_eq!(documented, 42);

    let arch_resp = client
        .get(format!("{base}/api/system/architecture"))
        .send()
        .await
        .expect("architecture");
    assert_eq!(arch_resp.status(), StatusCode::OK);
    let arch_json: Value = arch_resp.json().await.expect("arch json");
    assert_eq!(arch_json["modules"].as_array().unwrap().len(), 5);
    assert_eq!(arch_json["openTelemetry"]["otlpExporterEnabled"], true);
    // Anonymous, so it must not leak the collector address or any dead letters.
    assert!(arch_json["openTelemetry"].get("otlpEndpoint").is_none());
    assert!(arch_json["eventBus"].get("deadLetters").is_none());
    let expected_transport = match test_event_bus_transport() {
        EventBusTransport::InMemory => "in-memory",
        EventBusTransport::RabbitMq => "rabbitmq",
    };
    assert_eq!(arch_json["eventBus"]["transport"], expected_transport);
    assert_eq!(arch_json["messagingTransport"], expected_transport);

    let personas_resp = client
        .get(format!("{base}/api/system/demo-personas"))
        .send()
        .await
        .expect("personas");
    assert_eq!(personas_resp.status(), StatusCode::OK);
    assert_eq!(
        personas_resp
            .json::<Value>()
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        4
    );

    // -----------------------------------------------------------------------
    // 2. Users Module: Auth, RBAC, Registration, Profile Update, Role Change
    // -----------------------------------------------------------------------
    let (admin_token, _admin_id) =
        login(&client, &base, "admin@example.com", "Demo!Admin123").await;
    let (catalog_token, _) = login(&client, &base, "catalog@example.com", "Demo!Catalog123").await;
    let (warehouse_token, _) =
        login(&client, &base, "warehouse@example.com", "Demo!Warehouse123").await;
    let (buyer_token, buyer_id) = login(&client, &base, "buyer@example.com", "Demo!Buyer123").await;

    // Dead-letter replay RBAC & error paths
    assert_eq!(
        client
            .post(format!(
                "{base}/api/system/event-bus/dead-letters/{}/replay",
                Uuid::now_v7()
            ))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .post(format!(
                "{base}/api/system/event-bus/dead-letters/{}/replay",
                Uuid::now_v7()
            ))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(format!(
                "{base}/api/system/event-bus/dead-letters/not-a-uuid/replay"
            ))
            .bearer_auth(&admin_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .post(format!(
                "{base}/api/system/event-bus/dead-letters/{}/replay",
                Uuid::now_v7()
            ))
            .bearer_auth(&admin_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );

    // Login error cases & header edge cases
    assert_eq!(
        client
            .post(format!("{base}/api/users/login"))
            .body("{bad-json")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .post(format!("{base}/api/users/login"))
            .json(&json!({ "email": "admin@example.com", "password": "WrongPassword!" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .post(format!("{base}/api/users/login"))
            .json(&json!({ "email": "nobody@example.com", "password": "SomePassword!1" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // Auth middleware header variants (no auth, Basic, invalid Bearer, lowercase bearer)
    assert_eq!(
        client
            .get(format!("{base}/api/users/me"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .get(format!("{base}/api/users/me"))
            .header("Authorization", "Basic dXNlcjpwYXNz")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .get(format!("{base}/api/users/me"))
            .header("Authorization", "Bearer bad.token.here")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let me_resp = client
        .get(format!("{base}/api/users/me"))
        .header("Authorization", format!("bearer {buyer_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(me_resp.status(), StatusCode::OK);
    // Second call exercises permission cache hit
    assert_eq!(
        client
            .get(format!("{base}/api/users/me"))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Register user + duplicate conflict + validation error
    let reg_resp = client
        .post(format!("{base}/api/users/register"))
        .json(&json!({
            "email": "new.ops@example.com",
            "password": "Demo!NewOps123",
            "firstName": "Nova",
            "lastName": "Sterling"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_resp.status(), StatusCode::CREATED);
    let new_user_id = Uuid::parse_str(
        reg_resp.json::<Value>().await.unwrap()["userId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();

    assert_eq!(
        client
            .post(format!("{base}/api/users/register"))
            .json(&json!({
                "email": "new.ops@example.com",
                "password": "Demo!NewOps123",
                "firstName": "Nova",
                "lastName": "Sterling"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        client
            .post(format!("{base}/api/users/register"))
            .json(&json!({ "email": "bad", "password": "123", "firstName": "", "lastName": "" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // List users RBAC
    assert_eq!(
        client
            .get(format!("{base}/api/users"))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let users_list = client
        .get(format!("{base}/api/users"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(users_list.status(), StatusCode::OK);
    let users_page = users_list.json::<Value>().await.unwrap();
    assert!(users_page["items"].as_array().unwrap().len() >= 5);
    assert_eq!(users_page["page"], 1);
    assert_eq!(users_page["pageSize"], 25);
    let first_user_page: Value = client
        .get(format!("{base}/api/users?page=1&pageSize=2"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(first_user_page["items"].as_array().unwrap().len(), 2);
    assert_eq!(first_user_page["hasNextPage"], true);

    // Update profile -> triggers UserProfileUpdatedIntegrationEvent -> Orders customer projection
    assert_eq!(
        client
            .put(format!("{base}/api/users/me/profile"))
            .bearer_auth(&buyer_token)
            .json(&json!({ "firstName": "", "lastName": "" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .put(format!("{base}/api/users/me/profile"))
            .bearer_auth(&buyer_token)
            .json(&json!({ "firstName": "Liam", "lastName": "O'Connor-Updated" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );

    // Change user role + error paths
    assert_eq!(
        client
            .put(format!("{base}/api/users/{new_user_id}/role"))
            .bearer_auth(&buyer_token)
            .json(&json!({ "roleName": "Admin" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .put(format!("{base}/api/users/bad-uuid/role"))
            .bearer_auth(&admin_token)
            .json(&json!({ "roleName": "Admin" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .put(format!("{base}/api/users/{}/role", Uuid::now_v7()))
            .bearer_auth(&admin_token)
            .json(&json!({ "roleName": "Admin" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .put(format!("{base}/api/users/{new_user_id}/role"))
            .bearer_auth(&admin_token)
            .json(&json!({ "roleName": "NonExistentRole" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .put(format!("{base}/api/users/{new_user_id}/role"))
            .bearer_auth(&admin_token)
            .json(&json!({ "roleName": "WarehouseOperator" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );

    // Deactivated user login & token rejection
    let (new_ops_token, _) = login(&client, &base, "new.ops@example.com", "Demo!NewOps123").await;
    sqlx::query("UPDATE users.users SET is_active = FALSE WHERE id = $1")
        .bind(new_user_id)
        .execute(&app.pool)
        .await
        .expect("deactivate user");
    app.cache.remove(&format!("auth:permissions:{new_user_id}"));
    assert_eq!(
        client
            .post(format!("{base}/api/users/login"))
            .json(&json!({ "email": "new.ops@example.com", "password": "Demo!NewOps123" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .get(format!("{base}/api/users/me"))
            .bearer_auth(&new_ops_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    // -----------------------------------------------------------------------
    // 3. Catalog Module: Categories, Products, Search, Details, Price, Publish, Discontinue
    // -----------------------------------------------------------------------
    let cats: Value = client
        .get(format!("{base}/api/catalog/categories"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cats.as_array().unwrap().len(), 3);

    // Create category RBAC, validation, success, conflict
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/categories"))
            .bearer_auth(&buyer_token)
            .json(&json!({ "slug": "storage", "name": "Storage" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/categories"))
            .bearer_auth(&catalog_token)
            .json(&json!({ "slug": "bad slug!", "name": "" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    let cat_resp = client
        .post(format!("{base}/api/catalog/categories"))
        .bearer_auth(&catalog_token)
        .json(&json!({
            "slug": "nvme-storage",
            "name": "NVMe Storage Arrays",
            "description": "High-IOPS enterprise arrays"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cat_resp.status(), StatusCode::CREATED);
    let custom_cat_id = Uuid::parse_str(
        cat_resp.json::<Value>().await.unwrap()["categoryId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/categories"))
            .bearer_auth(&catalog_token)
            .json(&json!({ "slug": "nvme-storage", "name": "Dup" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );

    // Search products (filters & invalid categoryId)
    assert_eq!(
        client
            .get(format!("{base}/api/catalog/products?categoryId=not-a-uuid"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    let search_res: Value = client
        .get(format!(
            "{base}/api/catalog/products?search=BLADE&status=Active&page=1&pageSize=10"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let blade_product_id = Uuid::parse_str(search_res["items"][0]["id"].as_str().unwrap()).unwrap();

    let gpu_search: Value = client
        .get(format!("{base}/api/catalog/products?search=GPU-MOD-H200"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let gpu_product_id = Uuid::parse_str(gpu_search["items"][0]["id"].as_str().unwrap()).unwrap();

    // Get product by ID + error paths
    assert_eq!(
        client
            .get(format!("{base}/api/catalog/products/bad-id"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(format!("{base}/api/catalog/products/{}", Uuid::now_v7()))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(format!("{base}/api/catalog/products/{blade_product_id}"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Create product RBAC, validation, nonexistent category, duplicate SKU
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/products"))
            .bearer_auth(&buyer_token)
            .json(&json!({
                "categoryId": custom_cat_id,
                "sku": "NVME-1",
                "name": "NVMe",
                "unitPrice": 100.0,
                "weightGrams": 500
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/products"))
            .bearer_auth(&catalog_token)
            .json(&json!({
                "categoryId": Uuid::now_v7(),
                "sku": "NVME-MISS",
                "name": "NVMe",
                "unitPrice": 100.0,
                "weightGrams": 500
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/products"))
            .bearer_auth(&catalog_token)
            .json(&json!({
                "categoryId": custom_cat_id,
                "sku": "SRV-BLADE-X2",
                "name": "Duplicate SKU",
                "unitPrice": 100.0,
                "weightGrams": 500
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );

    // Create Draft product, update details, publish, update price, discontinue
    let draft_resp = client
        .post(format!("{base}/api/catalog/products"))
        .bearer_auth(&catalog_token)
        .json(&json!({
            "categoryId": custom_cat_id,
            "sku": "NVME-ARRAY-100",
            "name": "NVMe Array 100TB",
            "description": "Draft unit",
            "unitPrice": 2500.0,
            "currency": "USD",
            "weightGrams": 4200,
            "publishImmediately": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(draft_resp.status(), StatusCode::CREATED);
    let nvme_id = Uuid::parse_str(
        draft_resp.json::<Value>().await.unwrap()["productId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();

    // Update product details + errors
    assert_eq!(
        client
            .put(format!("{base}/api/catalog/products/{nvme_id}"))
            .bearer_auth(&buyer_token)
            .json(&json!({ "name": "X", "weightGrams": 100 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .put(format!("{base}/api/catalog/products/bad-id"))
            .bearer_auth(&catalog_token)
            .json(&json!({ "name": "X", "weightGrams": 100 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .put(format!("{base}/api/catalog/products/{nvme_id}"))
            .bearer_auth(&catalog_token)
            .json(&json!({ "name": "NVMe Array 100TB Gen2", "description": "Updated", "weightGrams": 4300 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );

    // Publish + duplicate publish conflict
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/products/{nvme_id}/publish"))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/products/bad-id/publish"))
            .bearer_auth(&catalog_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/products/{nvme_id}/publish"))
            .bearer_auth(&catalog_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/products/{nvme_id}/publish"))
            .bearer_auth(&catalog_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );

    // Update price (triggers ProductPriceUpdatedIntegrationEvent!)
    assert_eq!(
        client
            .put(format!("{base}/api/catalog/products/{nvme_id}/price"))
            .bearer_auth(&buyer_token)
            .json(&json!({ "unitPrice": 2700.0 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .put(format!("{base}/api/catalog/products/{nvme_id}/price"))
            .bearer_auth(&catalog_token)
            .json(&json!({ "unitPrice": 0.0 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .put(format!("{base}/api/catalog/products/{nvme_id}/price"))
            .bearer_auth(&catalog_token)
            .json(&json!({ "unitPrice": 2750.0 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );

    // Create EUR product for mixed currency check + a product to discontinue
    let eur_id = Uuid::parse_str(
        client
            .post(format!("{base}/api/catalog/products"))
            .bearer_auth(&catalog_token)
            .json(&json!({
                "categoryId": custom_cat_id,
                "sku": "EUR-NODE-01",
                "name": "EU Node",
                "unitPrice": 500.0,
                "currency": "EUR",
                "weightGrams": 1200,
                "publishImmediately": true
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["productId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();

    // Wait for Inventory to provision nvme_id and eur_id
    wait_for_async_drain(&app).await;

    // -----------------------------------------------------------------------
    // 4. Inventory Module: Stock queries, Restock, Adjust (Low Stock), Discontinue, Movements
    // -----------------------------------------------------------------------
    let all_stock: Value = client
        .get(format!("{base}/api/inventory/stock"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(all_stock["items"].as_array().unwrap().len() >= 7);
    assert!(all_stock["totalCount"].as_i64().unwrap() >= 7);

    let low_stock: Value = client
        .get(format!("{base}/api/inventory/stock?lowStockOnly=true"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!low_stock["items"].as_array().unwrap().is_empty());

    assert_eq!(
        client
            .get(format!("{base}/api/inventory/stock/bad-id"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(format!("{base}/api/inventory/stock/{}", Uuid::now_v7()))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let nvme_stock: Value = client
        .get(format!("{base}/api/inventory/stock/{nvme_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    // Inventory owns stock levels: a newly published product starts empty.
    assert_eq!(nvme_stock["quantityOnHand"], 0);
    assert_eq!(nvme_stock["reorderThreshold"], 0);
    assert_eq!(
        client
            .put(format!("{base}/api/inventory/stock/{nvme_id}/adjust"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "quantityDelta": 10, "reorderThreshold": 4, "reason": "Opening stock" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );

    // Restock + error paths
    assert_eq!(
        client
            .post(format!("{base}/api/inventory/stock/{nvme_id}/restock"))
            .bearer_auth(&buyer_token)
            .json(&json!({ "quantity": 5 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(format!("{base}/api/inventory/stock/bad-id/restock"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "quantity": 5 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .post(format!("{base}/api/inventory/stock/{nvme_id}/restock"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "quantity": 0 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .post(format!("{base}/api/inventory/stock/{nvme_id}/restock"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "quantity": 5, "reference": "PO-2026-01" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );

    // Adjust stock down to low-stock threshold (triggers LowStockDetectedDomainEvent -> Outbox!)
    assert_eq!(
        client
            .put(format!("{base}/api/inventory/stock/{nvme_id}/adjust"))
            .bearer_auth(&buyer_token)
            .json(&json!({ "quantityDelta": -1, "reason": "test" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .put(format!("{base}/api/inventory/stock/{nvme_id}/adjust"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "quantityDelta": -100, "reason": "too much" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .put(format!("{base}/api/inventory/stock/{nvme_id}/adjust"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "quantityDelta": -12, "reorderThreshold": 5, "reason": "Cycle count" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );

    // Movements queries & error paths
    assert_eq!(
        client
            .get(format!("{base}/api/inventory/movements"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .get(format!("{base}/api/inventory/movements?productId=bad"))
            .bearer_auth(&warehouse_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    let movs: Value = client
        .get(format!(
            "{base}/api/inventory/movements?productId={nvme_id}&limit=10"
        ))
        .bearer_auth(&warehouse_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(movs.as_array().unwrap().len() >= 3);

    supplier_receiving::verify(&client, &base, &warehouse_token, &buyer_token, nvme_id).await;

    // Discontinue nvme_id -> Inventory marks stock discontinued -> restock fails
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/products/{nvme_id}/discontinue"))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(format!("{base}/api/catalog/products/{nvme_id}/discontinue"))
            .bearer_auth(&catalog_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    wait_for_async_drain(&app).await;
    assert_eq!(
        client
            .post(format!("{base}/api/inventory/stock/{nvme_id}/restock"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "quantity": 5, "reference": "Blocked" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // CatalogPublicApi empty slice & active filter check
    assert!(app
        .catalog
        .public_api
        .get_active_products_by_ids(&[])
        .await
        .unwrap()
        .is_empty());
    let snap_map = app
        .catalog
        .public_api
        .get_active_products_by_ids(&[blade_product_id, nvme_id])
        .await
        .unwrap();
    assert!(snap_map.contains_key(&blade_product_id));
    assert!(!snap_map.contains_key(&nvme_id));

    // -----------------------------------------------------------------------
    // 5. Orders + Shipments Sagas (Happy Path, StockRejected, Cancel, Concurrency)
    // -----------------------------------------------------------------------
    // Order validation & RBAC & business rule errors
    assert_eq!(
        client
            .post(format!("{base}/api/orders"))
            .bearer_auth(&warehouse_token)
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(format!("{base}/api/orders"))
            .bearer_auth(&buyer_token)
            .json(&json!({
                "shippingStreet": "",
                "shippingCity": "",
                "shippingCountry": "",
                "shippingPostalCode": "",
                "items": []
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    // Unavailable/discontinued product
    assert_eq!(
        client
            .post(format!("{base}/api/orders"))
            .bearer_auth(&buyer_token)
            .json(&json!({
                "shippingStreet": "100 Main",
                "shippingCity": "Austin",
                "shippingCountry": "USA",
                "shippingPostalCode": "78701",
                "items": [{ "productId": nvme_id, "quantity": 1 }]
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    // Mixed currencies (USD + EUR)
    assert_eq!(
        client
            .post(format!("{base}/api/orders"))
            .bearer_auth(&buyer_token)
            .json(&json!({
                "shippingStreet": "100 Main",
                "shippingCity": "Austin",
                "shippingCountry": "USA",
                "shippingPostalCode": "78701",
                "items": [
                    { "productId": blade_product_id, "quantity": 1 },
                    { "productId": eur_id, "quantity": 1 }
                ]
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // Saga A: Happy path with duplicate product_id consolidation -> Confirmed -> Shipment -> Delivered
    let order_a_resp = client
        .post(format!("{base}/api/orders"))
        .bearer_auth(&buyer_token)
        .json(&json!({
            "recipientName": "Receiving Dock A",
            "shippingStreet": "742 Evergreen Terrace",
            "shippingCity": "Austin",
            "shippingCountry": "USA",
            "shippingPostalCode": "78701",
            "items": [
                { "productId": blade_product_id, "quantity": 1 },
                { "productId": blade_product_id, "quantity": 2 }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(order_a_resp.status(), StatusCode::CREATED);
    let order_a_id = Uuid::parse_str(
        order_a_resp.json::<Value>().await.unwrap()["orderId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();

    let confirmed_order =
        poll_order_status(&client, &base, &buyer_token, order_a_id, "Confirmed").await;
    assert_eq!(confirmed_order["items"].as_array().unwrap().len(), 1);
    assert_eq!(confirmed_order["items"][0]["quantity"], 3);

    // Orders list, filters, overview, error paths
    assert_eq!(
        client
            .get(format!("{base}/api/orders"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .get(format!("{base}/api/orders?mineOnly=false&status=Confirmed"))
            .bearer_auth(&admin_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let empty_orders: Value = client
        .get(format!("{base}/api/orders?status=Delivered"))
        .bearer_auth(&buyer_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(empty_orders["items"].as_array().unwrap().len(), 0);
    assert_eq!(
        client
            .get(format!("{base}/api/orders/bad-id"))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(format!("{base}/api/orders/{}", Uuid::now_v7()))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let overview: Value = client
        .get(format!("{base}/api/orders/overview"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(overview["confirmedCount"].as_i64().unwrap() >= 1);

    // Wait for shipment creation & drive Picking -> Packed -> Dispatched -> Delivered
    wait_for_async_drain(&app).await;
    let shipments: Value = client
        .get(format!("{base}/api/shipments?status=Pending"))
        .bearer_auth(&warehouse_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let shipment_a = shipments["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["orderId"].as_str() == Some(&order_a_id.to_string()))
        .expect("shipment created for order A");
    let shipment_a_id = Uuid::parse_str(shipment_a["id"].as_str().unwrap()).unwrap();

    // Shipment read + RBAC + error paths
    assert_eq!(
        client
            .get(format!("{base}/api/shipments"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .get(format!("{base}/api/shipments/bad-id"))
            .bearer_auth(&warehouse_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(format!("{base}/api/shipments/{}", Uuid::now_v7()))
            .bearer_auth(&warehouse_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(format!("{base}/api/shipments/{shipment_a_id}"))
            .bearer_auth(&warehouse_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(format!(
                "{base}/api/shipments/{shipment_a_id}/start-picking"
            ))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // Deliver before dispatch -> 409 Conflict
    assert_eq!(
        client
            .post(format!("{base}/api/shipments/{shipment_a_id}/deliver"))
            .bearer_auth(&warehouse_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );

    assert_eq!(
        client
            .post(format!(
                "{base}/api/shipments/{shipment_a_id}/start-picking"
            ))
            .bearer_auth(&warehouse_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        client
            .post(format!("{base}/api/shipments/{shipment_a_id}/pack"))
            .bearer_auth(&warehouse_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        client
            .post(format!("{base}/api/shipments/{shipment_a_id}/dispatch"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "carrier": "" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .post(format!("{base}/api/shipments/{shipment_a_id}/dispatch"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "carrier": "FedEx Freight", "trackingCode": "fx-998877" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );

    let shipped_order =
        poll_order_status(&client, &base, &buyer_token, order_a_id, "Shipped").await;
    assert_eq!(shipped_order["carrier"], "FedEx Freight");
    assert_eq!(shipped_order["trackingCode"], "FX-998877");

    // Cancelling shipped order fails with 409 Conflict
    assert_eq!(
        client
            .post(format!("{base}/api/orders/{order_a_id}/cancel"))
            .bearer_auth(&buyer_token)
            .json(&json!({ "reason": "Too late" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );

    assert_eq!(
        client
            .post(format!("{base}/api/shipments/{shipment_a_id}/deliver"))
            .bearer_auth(&warehouse_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    poll_order_status(&client, &base, &buyer_token, order_a_id, "Delivered").await;

    // Verify stock was committed on dispatch (18 -> 15 on hand, 0 reserved)
    wait_for_async_drain(&app).await;
    let blade_stock: Value = client
        .get(format!("{base}/api/inventory/stock/{blade_product_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(blade_stock["quantityOnHand"], 15);
    assert_eq!(blade_stock["quantityReserved"], 0);

    // Saga B: Stock Shortage Rejection
    let order_b_id = Uuid::parse_str(
        client
            .post(format!("{base}/api/orders"))
            .bearer_auth(&buyer_token)
            .json(&json!({
                "shippingStreet": "100 Main",
                "shippingCity": "Austin",
                "shippingCountry": "USA",
                "shippingPostalCode": "78701",
                "items": [{ "productId": gpu_product_id, "quantity": 50 }]
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["orderId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let rejected_order =
        poll_order_status(&client, &base, &buyer_token, order_b_id, "StockRejected").await;
    assert!(rejected_order["rejectionReason"]
        .as_str()
        .unwrap()
        .contains("GPU-MOD-H200"));

    // Saga C: Order Cancellation with empty body (OptionalJson) -> Releases stock & cancels shipment
    let order_c_id = Uuid::parse_str(
        client
            .post(format!("{base}/api/orders"))
            .bearer_auth(&buyer_token)
            .json(&json!({
                "shippingStreet": "100 Main",
                "shippingCity": "Austin",
                "shippingCountry": "USA",
                "shippingPostalCode": "78701",
                "items": [{ "productId": blade_product_id, "quantity": 2 }]
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["orderId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    poll_order_status(&client, &base, &buyer_token, order_c_id, "Confirmed").await;
    wait_for_async_drain(&app).await;

    assert_eq!(
        client
            .post(format!("{base}/api/orders/{order_c_id}/cancel"))
            .bearer_auth(&warehouse_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(format!("{base}/api/orders/bad-id/cancel"))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .post(format!("{base}/api/orders/{order_c_id}/cancel"))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    wait_for_async_drain(&app).await;

    let blade_stock_after_cancel: Value = client
        .get(format!("{base}/api/inventory/stock/{blade_product_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(blade_stock_after_cancel["quantityReserved"], 0);

    let cancelled_shipments: Value = client
        .get(format!("{base}/api/shipments?status=Cancelled"))
        .bearer_auth(&warehouse_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(cancelled_shipments["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["orderId"].as_str() == Some(&order_c_id.to_string())));

    // Saga D: Fallback customer creation when orders.customers projection row is missing
    sqlx::query("DELETE FROM orders.customers WHERE id = $1")
        .bind(buyer_id)
        .execute(&app.pool)
        .await
        .expect("delete customer projection");
    let order_d_resp = client
        .post(format!("{base}/api/orders"))
        .bearer_auth(&buyer_token)
        .json(&json!({
            "shippingStreet": "100 Main",
            "shippingCity": "Austin",
            "shippingCountry": "USA",
            "shippingPostalCode": "78701",
            "items": [{ "productId": blade_product_id, "quantity": 1 }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(order_d_resp.status(), StatusCode::CREATED);

    // Saga E: Concurrent FOR UPDATE reservation contention (3 stock, 5 orders x 2 qty -> 1 Confirmed, 4 StockRejected)
    let scarce_id = Uuid::parse_str(
        client
            .post(format!("{base}/api/catalog/products"))
            .bearer_auth(&catalog_token)
            .json(&json!({
                "categoryId": custom_cat_id,
                "sku": "SCARCE-LOCK-01",
                "name": "Scarce Lock Node",
                "unitPrice": 1000.0,
                "currency": "USD",
                "weightGrams": 1000,
                "publishImmediately": true
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["productId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    wait_for_async_drain(&app).await;
    // Inventory owns stock levels: a published product starts empty until the warehouse counts it in.
    assert_eq!(
        client
            .put(format!("{base}/api/inventory/stock/{scarce_id}/adjust"))
            .bearer_auth(&warehouse_token)
            .json(&json!({ "quantityDelta": 3, "reorderThreshold": 1, "reason": "Opening stock" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );

    let mut futs = Vec::new();
    for _ in 0..5 {
        let c = client.clone();
        let b = base.clone();
        let tok = buyer_token.clone();
        futs.push(tokio::spawn(async move {
            let r = c
                .post(format!("{b}/api/orders"))
                .bearer_auth(&tok)
                .json(&json!({
                    "shippingStreet": "500 Concurrency Way",
                    "shippingCity": "Austin",
                    "shippingCountry": "USA",
                    "shippingPostalCode": "78701",
                    "items": [{ "productId": scarce_id, "quantity": 2 }]
                }))
                .send()
                .await
                .expect("concurrent order");
            assert_eq!(r.status(), StatusCode::CREATED);
            Uuid::parse_str(
                r.json::<Value>().await.unwrap()["orderId"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap()
        }));
    }
    let mut concurrent_ids = Vec::new();
    for f in futs {
        concurrent_ids.push(f.await.unwrap());
    }
    wait_for_async_drain(&app).await;

    let mut confirmed = 0;
    let mut rejected = 0;
    for oid in concurrent_ids {
        let o: Value = client
            .get(format!("{base}/api/orders/{oid}"))
            .bearer_auth(&buyer_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        match o["status"].as_str() {
            Some("Confirmed") => confirmed += 1,
            Some("StockRejected") => rejected += 1,
            other => panic!("Unexpected concurrent order status: {other:?}"),
        }
    }
    assert_eq!(confirmed, 1);
    assert_eq!(rejected, 4);

    let scarce_stock: Value = client
        .get(format!("{base}/api/inventory/stock/{scarce_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(scarce_stock["availableQuantity"], 1);
    assert_eq!(scarce_stock["quantityReserved"], 2);

    // Verify mock OTLP collector received exported trace batches
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        !received_otlp.lock().unwrap().is_empty(),
        "Expected OtlpHttpExporter to ship recorded spans to mock /v1/traces"
    );

    server_handle.abort();
    otlp_handle.abort();
    app.shutdown().await;
    app.pool.close().await;
}

async fn spawn_mock_oidc_idp() -> (
    String,
    jsonwebtoken::EncodingKey,
    String,
    tokio::task::JoinHandle<()>,
) {
    const TEST_ED25519_PRIVATE_PEM: &[u8] = b"-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIDq111XU+aH0NZISLwHrIihFkhdU+CzK40+OZ6QL+1Gf\n-----END PRIVATE KEY-----\n";
    const TEST_ED25519_PUBLIC_X: &str = "FDwq2BnohGOnWQThvyMHIuWySJE6O6mqMNMU58Hjm9I";
    const KID: &str = "modular-monolith-test-ed25519-1";

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let issuer = format!("http://{addr}");
    let issuer_for_disc = issuer.clone();

    let router = axum::Router::new()
        .route(
            "/.well-known/openid-configuration",
            axum::routing::get(move || {
                let iss = issuer_for_disc.clone();
                async move {
                    axum::Json(json!({
                        "issuer": iss,
                        "jwks_uri": format!("{iss}/jwks"),
                    }))
                }
            }),
        )
        .route(
            "/jwks",
            axum::routing::get(|| async {
                axum::Json(json!({
                    "keys": [{
                        "kty": "OKP",
                        "crv": "Ed25519",
                        "use": "sig",
                        "alg": "EdDSA",
                        "kid": KID,
                        "x": TEST_ED25519_PUBLIC_X,
                    }]
                }))
            }),
        );

    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    let encoding_key = jsonwebtoken::EncodingKey::from_ed_pem(TEST_ED25519_PRIVATE_PEM).unwrap();
    (issuer, encoding_key, KID.to_string(), handle)
}

#[tokio::test]
async fn oidc_mode_jit_provisioning_local_auth_disabled_and_dead_letter_replay() {
    let Some(db_url) = test_db_url() else {
        return;
    };
    let _guard = DB_TEST_LOCK.lock().await;

    let (idp_issuer, idp_key, idp_kid, idp_handle) = spawn_mock_oidc_idp().await;

    // Boot OIDC app against existing migrated/seeded DB (also exercises idempotent re-seed early return!)
    let mut cfg = default_test_config(db_url);
    cfg.auth_config.mode = "Oidc".into();
    cfg.auth_config.oidc_authority = Some(idp_issuer.clone());
    cfg.auth_config.oidc_audience = Some("modular-monolith-api".into());
    cfg.auth_config.oidc_require_https_metadata = false;
    cfg.auth_config.oidc_auto_provision_users = true;
    cfg.expose_demo_personas = false;

    let app = build_app(cfg).await.expect("build OIDC app");
    let (base, server_handle) = spawn_http_server(app.router.clone()).await;
    let client = Client::new();

    // Demo personas stay mapped but are empty when they are not exposed.
    let personas = client
        .get(format!("{base}/api/system/demo-personas"))
        .send()
        .await
        .unwrap();
    assert_eq!(personas.status(), StatusCode::OK);
    assert_eq!(personas.json::<Value>().await.unwrap(), json!([]));

    let arch: Value = client
        .get(format!("{base}/api/system/architecture"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(arch["authentication"]["mode"], "Oidc");
    assert_eq!(arch["authentication"]["oidcAuthority"], idp_issuer);

    // Local auth endpoints disabled in OIDC mode
    assert_eq!(
        client
            .post(format!("{base}/api/users/register"))
            .json(&json!({
                "email": "blocked@example.com",
                "password": "Password!123",
                "firstName": "No",
                "lastName": "Local"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .post(format!("{base}/api/users/login"))
            .json(&json!({ "email": "admin@example.com", "password": "Demo!Admin123" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // Invalid token and symmetric HS512 token in OIDC mode -> 401
    assert_eq!(
        client
            .get(format!("{base}/api/users/me"))
            .bearer_auth("invalid.jwt.token")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let forged_hs512 = issue_hs512_jwt(
        &app.auth_config,
        Uuid::now_v7(),
        "forged-sub",
        "forged@example.com",
        &["Admin".to_string()],
    )
    .expect("issue hs512 token");
    assert_eq!(
        client
            .get(format!("{base}/api/users/me"))
            .bearer_auth(&forged_hs512)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    let sign_oidc = |claims: &modular_monolith_common::auth::JwtClaims| {
        let mut header = jsonwebtoken::Header::new(jsonwebtoken::Algorithm::EdDSA);
        header.kid = Some(idp_kid.clone());
        jsonwebtoken::encode(&header, claims, &idp_key).expect("encode EdDSA oidc jwt")
    };

    // JIT auto-provisioning for brand new external identity
    let ext_sub = format!("oidc|{}", Uuid::now_v7());
    let ext_email = format!("jit-{}@example.com", Uuid::now_v7().simple());
    let oidc_claims = modular_monolith_common::auth::JwtClaims {
        sub: ext_sub.clone(),
        uid: None,
        nameid: None,
        email: Some(ext_email.clone()),
        given_name: Some("External".into()),
        family_name: Some("Buyer".into()),
        name: None,
        jti: Uuid::now_v7().to_string(),
        iss: idp_issuer.clone(),
        aud: Value::String("modular-monolith-api".into()),
        iat: Utc::now().timestamp() as usize,
        exp: (Utc::now().timestamp() + 3600) as usize,
        roles: vec![],
    };
    let oidc_jwt = sign_oidc(&oidc_claims);

    let me_jit = client
        .get(format!("{base}/api/users/me"))
        .bearer_auth(&oidc_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(me_jit.status(), StatusCode::OK);
    let me_jit_json: Value = me_jit.json().await.unwrap();
    assert_eq!(me_jit_json["email"], ext_email);

    // Clear cache and call again -> hits existing identity lookup in provision_external_user
    let key = modular_monolith_common::auth::external_identity_key(&idp_issuer, &ext_sub);
    app.cache.remove(&format!("auth:permissions:{key}"));
    assert_eq!(
        client
            .get(format!("{base}/api/users/me"))
            .bearer_auth(&oidc_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // A new external subject must never inherit an existing account by email.
    let admin_sub = format!("oidc|admin-{}", Uuid::now_v7().simple());
    let admin_claims = modular_monolith_common::auth::JwtClaims {
        sub: admin_sub.clone(),
        uid: None,
        nameid: None,
        email: Some("admin@example.com".into()),
        given_name: None,
        family_name: None,
        name: None,
        jti: Uuid::now_v7().to_string(),
        iss: idp_issuer.clone(),
        aud: Value::String("modular-monolith-api".into()),
        iat: Utc::now().timestamp() as usize,
        exp: (Utc::now().timestamp() + 3600) as usize,
        roles: vec![],
    };
    let admin_oidc_jwt = sign_oidc(&admin_claims);

    let linked_me = client
        .get(format!("{base}/api/users/me"))
        .bearer_auth(&admin_oidc_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(linked_me.status(), StatusCode::UNAUTHORIZED);

    // A refused identity cannot replay an administrative dead letter.
    let _ = app
        .event_bus
        .publish_raw(RawIntegrationEvent {
            id: Uuid::now_v7(),
            event_type_name: "OrderPlacedIntegrationEvent".into(),
            topic_name: "order-placed".into(),
            occurred_on_utc: Utc::now(),
            payload: json!({ "corrupted": true }),
            trace_parent: None,
        })
        .await;
    // In-memory reports the dead letter to the publisher; RabbitMQ dead-letters it after the confirm.
    let deadline = Instant::now() + Duration::from_secs(10);
    while app.bus_diagnostics.dead_letters().is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let dl_id = app.bus_diagnostics.dead_letters()[0].id;
    let replay_resp = client
        .post(format!(
            "{base}/api/system/event-bus/dead-letters/{dl_id}/replay"
        ))
        .bearer_auth(&admin_oidc_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp.status(), StatusCode::UNAUTHORIZED);

    server_handle.abort();
    app.shutdown().await;
    app.pool.close().await;

    // Test OIDC with auto_provision = false rejects unknown external identity
    let mut no_jit_cfg = default_test_config(test_db_url().unwrap());
    no_jit_cfg.apply_migrations = false;
    no_jit_cfg.seed_demo_data = false;
    no_jit_cfg.auth_config.mode = "Oidc".into();
    no_jit_cfg.auth_config.oidc_authority = Some(idp_issuer.clone());
    no_jit_cfg.auth_config.oidc_audience = Some("modular-monolith-api".into());
    no_jit_cfg.auth_config.oidc_require_https_metadata = false;
    no_jit_cfg.auth_config.oidc_auto_provision_users = false;
    let no_jit_app = build_app(no_jit_cfg).await.expect("build no-jit app");
    let (no_jit_base, no_jit_handle) = spawn_http_server(no_jit_app.router.clone()).await;

    let unknown_claims = modular_monolith_common::auth::JwtClaims {
        sub: format!("oidc|unknown-{}", Uuid::now_v7()),
        uid: None,
        nameid: None,
        email: None,
        given_name: None,
        family_name: None,
        name: None,
        jti: Uuid::now_v7().to_string(),
        iss: idp_issuer.clone(),
        aud: Value::String("modular-monolith-api".into()),
        iat: Utc::now().timestamp() as usize,
        exp: (Utc::now().timestamp() + 3600) as usize,
        roles: vec![],
    };
    let unknown_jwt = sign_oidc(&unknown_claims);
    assert_eq!(
        client
            .get(format!("{no_jit_base}/api/users/me"))
            .bearer_auth(&unknown_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    no_jit_handle.abort();
    no_jit_app.shutdown().await;
    no_jit_app.pool.close().await;
    idp_handle.abort();
}

#[tokio::test]
async fn module_tx_inbox_idempotency_outbox_errors_and_schema_health() {
    let Some(db_url) = test_db_url() else {
        return;
    };
    let _guard = DB_TEST_LOCK.lock().await;

    let mut cfg = default_test_config(db_url.clone());
    cfg.seed_demo_data = false;
    let app = build_app(cfg).await.expect("build app");

    // 1. Schema health & public schema isolation verification (both Ok and Err paths)
    assert!(check_schema_health(&app.pool, "nonexistent_schema_xyz")
        .await
        .is_err());
    verify_zero_public_schema_tables(&app.pool)
        .await
        .expect("0 public tables");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS public._modular_monolith_isolation_probe (id int PRIMARY KEY)",
    )
    .execute(&app.pool)
    .await
    .expect("create temp probe table");
    let probe_err = verify_zero_public_schema_tables(&app.pool).await;
    sqlx::query("DROP TABLE IF EXISTS public._modular_monolith_isolation_probe")
        .execute(&app.pool)
        .await
        .expect("drop temp probe table");
    assert!(probe_err.is_err());
    verify_zero_public_schema_tables(&app.pool)
        .await
        .expect("clean again");

    // 2. Active module transaction branches across all 5 module repositories + rollback + nested reuse
    let wakeup = OutboxWakeupSignal::new();

    // Users inside active tx (insert in tx, then nested tx update)
    let tx_user_id = run_in_module_tx(&app.pool, "users", &wakeup, async {
        RegisterUserHandler::handle(
            &app.users.db,
            &app.users.clock,
            RegisterUserCommand {
                email: format!("tx-{}@example.com", Uuid::now_v7().simple()),
                password: "Password!123".into(),
                first_name: "Tx".into(),
                last_name: "User".into(),
            },
        )
        .await
    })
    .await
    .expect("users insert tx");

    run_in_module_tx(&app.pool, "users", &wakeup, async {
        run_in_module_tx(&app.pool, "users", &wakeup, async {
            UpdateUserProfileHandler::handle(
                &app.users.db,
                &app.users.clock,
                UpdateUserProfileCommand {
                    user_id: tx_user_id,
                    first_name: "TxUpdated".into(),
                    last_name: "User".into(),
                },
            )
            .await
        })
        .await
    })
    .await
    .expect("users update tx");
    assert!(GetUserHandler::handle(&app.users.pool, tx_user_id)
        .await
        .is_ok());

    // Rollback branch of run_in_module_tx
    let rollback_res: Result<(), AppError> = run_in_module_tx(&app.pool, "users", &wakeup, async {
        Err(AppError::problem("Test.Rollback", "force rollback"))
    })
    .await;
    assert!(rollback_res.is_err());

    // Catalog inside active tx (insert in tx, then update in tx)
    let tx_cat_id = CreateCategoryHandler::handle(
        &app.catalog.db,
        &app.catalog.clock,
        CreateCategoryCommand {
            slug: format!("tx-cat-{}", Uuid::now_v7().simple()),
            name: "Tx Cat".into(),
            description: "Desc".into(),
        },
    )
    .await
    .expect("tx cat");
    let tx_prod_id = run_in_module_tx(&app.pool, "catalog", &wakeup, async {
        CreateProductHandler::handle(
            &app.catalog.db,
            &app.catalog.clock,
            CreateProductCommand {
                category_id: tx_cat_id,
                sku: format!("TX-SKU-{}", &Uuid::now_v7().simple().to_string()[24..]),
                name: "Tx Prod".into(),
                description: "Desc".into(),
                unit_price: Decimal::new(9900, 2),
                currency: "USD".into(),
                weight_grams: 500,
                publish_immediately: true,
            },
        )
        .await
    })
    .await
    .expect("catalog insert tx");

    run_in_module_tx(&app.pool, "catalog", &wakeup, async {
        UpdateProductDetailsHandler::handle(
            &app.catalog.db,
            &app.catalog.clock,
            UpdateProductDetailsCommand {
                product_id: tx_prod_id,
                name: "Tx Prod Renamed".into(),
                description: "Desc2".into(),
                weight_grams: 600,
            },
        )
        .await
    })
    .await
    .expect("catalog update tx");

    // Inventory direct (non-tx) & edge cases: provision, duplicate provision, reserve unprovisioned,
    // reserve valid, duplicate reserve, release, commit, discontinue missing
    let direct_prod_id = Uuid::now_v7();
    ProvisionStockItemHandler::handle(
        &app.inventory.db,
        &app.inventory.clock,
        direct_prod_id,
        "DIRECT-SKU",
        "Direct Item",
        4,
        1,
    )
    .await
    .expect("provision");
    ProvisionStockItemHandler::handle(
        &app.inventory.db,
        &app.inventory.clock,
        direct_prod_id,
        "DIRECT-SKU",
        "Direct Item",
        4,
        1,
    )
    .await
    .expect("idempotent provision");
    MarkStockDiscontinuedHandler::handle(&app.inventory.db, &app.inventory.clock, Uuid::now_v7())
        .await
        .expect("missing discontinue noop");

    let unprov_order_id = Uuid::now_v7();
    ReserveOrderStockHandler::handle(
        &app.inventory.db,
        &app.inventory.clock,
        ReserveOrderStockCommand {
            customer_id: None,
            order_id: unprov_order_id,
            order_number: "ORD-UNPROV".into(),
            recipient_name: "Test".into(),
            shipping_street: "1".into(),
            shipping_city: "C".into(),
            shipping_country: "US".into(),
            shipping_postal_code: "10001".into(),
            lines: vec![ReserveOrderStockLine {
                product_id: Uuid::now_v7(),
                sku: "MISSING-SKU".into(),
                product_name: "Missing".into(),
                quantity: 1,
            }],
        },
    )
    .await
    .expect("reject unprovisioned");

    let direct_order_id = Uuid::now_v7();
    let reserve_cmd = ReserveOrderStockCommand {
        customer_id: None,
        order_id: direct_order_id,
        order_number: "ORD-DIRECT".into(),
        recipient_name: "Test".into(),
        shipping_street: "1".into(),
        shipping_city: "C".into(),
        shipping_country: "US".into(),
        shipping_postal_code: "10001".into(),
        lines: vec![ReserveOrderStockLine {
            product_id: direct_prod_id,
            sku: "DIRECT-SKU".into(),
            product_name: "Direct Item".into(),
            quantity: 2,
        }],
    };
    ReserveOrderStockHandler::handle(&app.inventory.db, &app.inventory.clock, reserve_cmd.clone())
        .await
        .expect("reserve outside tx");
    // Idempotent second reserve
    ReserveOrderStockHandler::handle(&app.inventory.db, &app.inventory.clock, reserve_cmd)
        .await
        .expect("idempotent reserve");
    ReleaseOrderStockHandler::handle(
        &app.inventory.db,
        &app.inventory.clock,
        Uuid::now_v7(),
        "ORD-NONE",
    )
    .await
    .expect("release missing noop");
    ReleaseOrderStockHandler::handle(
        &app.inventory.db,
        &app.inventory.clock,
        direct_order_id,
        "ORD-DIRECT",
    )
    .await
    .expect("release outside tx");
    ReleaseOrderStockHandler::handle(
        &app.inventory.db,
        &app.inventory.clock,
        direct_order_id,
        "ORD-DIRECT",
    )
    .await
    .expect("release already released noop");
    CommitDispatchedStockHandler::handle(
        &app.inventory.db,
        &app.inventory.clock,
        Uuid::now_v7(),
        "SHP-NONE",
    )
    .await
    .expect("commit missing noop");
    CommitDispatchedStockHandler::handle(
        &app.inventory.db,
        &app.inventory.clock,
        direct_order_id,
        "SHP-NONE",
    )
    .await
    .expect("commit non-reserved noop");

    // Orders direct & inside tx edge cases
    let direct_cust_id = Uuid::now_v7();
    UpsertCustomerHandler::handle(
        &app.orders.db,
        &app.orders.clock,
        direct_cust_id,
        "direct@example.com",
        "Direct",
        "Buyer",
        Utc::now(),
    )
    .await
    .expect("insert customer outside tx");
    UpsertCustomerHandler::handle(
        &app.orders.db,
        &app.orders.clock,
        direct_cust_id,
        "direct@example.com",
        "Direct2",
        "Buyer2",
        Utc::now(),
    )
    .await
    .expect("update customer outside tx");
    assert!(PlaceOrderHandler::handle(
        &app.orders.db,
        app.orders.catalog_public_api.as_ref(),
        &app.orders.clock,
        PlaceOrderCommand {
            customer_id: Uuid::now_v7(),
            fallback_email: None,
            recipient_name: None,
            shipping_street: "1".into(),
            shipping_city: "C".into(),
            shipping_country: "US".into(),
            shipping_postal_code: "10001".into(),
            items: vec![PlaceOrderLineRequest {
                product_id: tx_prod_id,
                quantity: 1,
            }],
            idempotency_key: None,
        }
    )
    .await
    .is_err());

    let tx_order_id = run_in_module_tx(&app.pool, "orders", &wakeup, async {
        let oid = PlaceOrderHandler::handle(
            &app.orders.db,
            app.orders.catalog_public_api.as_ref(),
            &app.orders.clock,
            PlaceOrderCommand {
                customer_id: direct_cust_id,
                fallback_email: None,
                recipient_name: None,
                shipping_street: "1".into(),
                shipping_city: "C".into(),
                shipping_country: "US".into(),
                shipping_postal_code: "10001".into(),
                items: vec![PlaceOrderLineRequest {
                    product_id: tx_prod_id,
                    quantity: 1,
                }],
                idempotency_key: None,
            },
        )
        .await?;
        ConfirmOrderStockHandler::handle(&app.orders.db, &app.orders.clock, oid).await?;
        Ok(oid)
    })
    .await
    .expect("orders inside tx");
    ConfirmOrderStockHandler::handle(&app.orders.db, &app.orders.clock, Uuid::now_v7())
        .await
        .expect("noop");
    RejectOrderStockHandler::handle(&app.orders.db, &app.orders.clock, Uuid::now_v7(), "x")
        .await
        .expect("noop");
    MarkOrderShippedHandler::handle(
        &app.orders.db,
        &app.orders.clock,
        Uuid::now_v7(),
        "UPS",
        "T",
    )
    .await
    .expect("noop");
    MarkOrderDeliveredHandler::handle(&app.orders.db, &app.orders.clock, Uuid::now_v7())
        .await
        .expect("noop");

    // Shipments direct (outside tx) & inside tx edge cases
    let shp = &app.shipments;
    let direct_shp_id = CreateShipmentForOrderHandler::handle(
        &shp.db,
        &shp.clock,
        CreateShipmentForOrderCommand {
            customer_id: None,
            order_id: tx_order_id,
            order_number: "ORD-TX".into(),
            recipient_name: "Direct".into(),
            shipping_street: "1".into(),
            shipping_city: "C".into(),
            shipping_country: "US".into(),
            shipping_postal_code: "10001".into(),
            items: vec![],
        },
    )
    .await
    .expect("create shipment outside tx");
    // Idempotent create returns same ID
    let dup_shp_id = CreateShipmentForOrderHandler::handle(
        &shp.db,
        &shp.clock,
        CreateShipmentForOrderCommand {
            customer_id: None,
            order_id: tx_order_id,
            order_number: "ORD-TX".into(),
            recipient_name: "Direct".into(),
            shipping_street: "1".into(),
            shipping_city: "C".into(),
            shipping_country: "US".into(),
            shipping_postal_code: "10001".into(),
            items: vec![],
        },
    )
    .await
    .expect("idempotent create shipment");
    assert_eq!(direct_shp_id, dup_shp_id);
    CancelShipmentByOrderHandler::handle(&shp.db, &shp.clock, Uuid::now_v7())
        .await
        .expect("cancel missing shipment noop");
    run_in_module_tx(&app.pool, "shipments", &wakeup, async {
        StartShipmentPickingHandler::handle(&shp.db, &shp.clock, direct_shp_id).await?;
        DispatchShipmentHandler::handle(
            &shp.db,
            &shp.clock,
            DispatchShipmentCommand {
                shipment_id: direct_shp_id,
                carrier: "DHL".into(),
                tracking_code: None,
            },
        )
        .await?;
        // Cancelling already-dispatched shipment returns Ok(()) preserving warehouse integrity
        CancelShipmentByOrderHandler::handle(&shp.db, &shp.clock, tx_order_id).await
    })
    .await
    .expect("shipments inside tx");

    // 3. Claim-first inbox: duplicates (sequential and concurrent) run once; a failure releases the claim.
    let sink = SpanSink::in_memory();
    let inbox = Inbox::new(
        app.pool.clone(),
        "users",
        OutboxWakeupSignal::new(),
        Some(sink.clone()),
    );
    let runs = Arc::new(AtomicUsize::new(0));
    let counting = |runs: Arc<AtomicUsize>| {
        move |_ev: UserRegisteredIntegrationEvent| async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            runs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    };
    let sample_ev = UserRegisteredIntegrationEvent {
        id: Uuid::now_v7(),
        occurred_on_utc: Utc::now(),
        user_id: Uuid::now_v7(),
        email: "inbox@example.com".into(),
        first_name: "In".into(),
        last_name: "Box".into(),
    };
    let (first, second) = tokio::join!(
        inbox.consume(
            "Test.IdempotentConsumer",
            sample_ev.clone(),
            counting(Arc::clone(&runs))
        ),
        inbox.consume(
            "Test.IdempotentConsumer",
            sample_ev.clone(),
            counting(Arc::clone(&runs))
        ),
    );
    first.expect("first concurrent consume");
    second.expect("second concurrent consume");
    inbox
        .consume(
            "Test.IdempotentConsumer",
            sample_ev.clone(),
            counting(Arc::clone(&runs)),
        )
        .await
        .expect("sequential duplicate skipped");
    assert_eq!(runs.load(Ordering::SeqCst), 1);

    let failing_ev = UserRegisteredIntegrationEvent {
        id: Uuid::now_v7(),
        ..sample_ev
    };
    let fail_res = inbox
        .consume("Test.FailingConsumer", failing_ev.clone(), |_ev| async {
            Err(AppError::failure("Test.Inbox", "simulated inbox failure"))
        })
        .await;
    assert!(fail_res.is_err());
    inbox
        .consume(
            "Test.FailingConsumer",
            failing_ev,
            counting(Arc::clone(&runs)),
        )
        .await
        .expect("retry after a rolled-back claim");
    assert_eq!(runs.load(Ordering::SeqCst), 2);
    assert!(!sink.recorded().is_empty());

    // 4. Outbox retries: a failing row is retried, then parked with its truncated error.
    // Stop the module outboxes so only the processor below claims rows.
    app.shutdown().await;
    sqlx::query("DELETE FROM users.outbox_messages WHERE processed_on_utc IS NULL")
        .execute(&app.pool)
        .await
        .unwrap();
    let mut tx = app.pool.begin().await.unwrap();
    assert!(!insert_outbox_events(&mut tx, "users", &[]).await.unwrap());
    let env = DomainEventEnvelope::new("SyntheticLongErrorEvent", Utc::now(), &json!({ "a": 1 }));
    let env_id = env.id;
    assert!(insert_outbox_events(&mut tx, "users", &[env])
        .await
        .unwrap());
    tx.commit().await.unwrap();
    // A row without the `.v1` suffix is never dispatched by a versioned route.
    let unversioned_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users.outbox_messages (id, type, content, occurred_on_utc) \
         VALUES ($1, 'SyntheticLongErrorEvent', '{}'::jsonb, now())",
    )
    .bind(unversioned_id)
    .execute(&app.pool)
    .await
    .unwrap();

    let handled = Arc::new(AtomicUsize::new(0));
    let mut routes = OutboxRoutes::default();
    let handled_in_route = Arc::clone(&handled);
    routes.on(
        "SyntheticLongErrorEvent",
        "LongErrorHandler",
        move |_id, _at, _ev: Value| {
            let handled = Arc::clone(&handled_in_route);
            async move {
                handled.fetch_add(1, Ordering::SeqCst);
                Err(AppError::failure("Outbox.HugeErr", "x".repeat(2500)))
            }
        },
    );
    let processor = OutboxProcessor::new(
        app.pool.clone(),
        "users",
        "UsersDbContext",
        routes,
        OutboxWakeupSignal::new(),
        OutboxOptions {
            max_attempts: 2,
            retry_delay_seconds: 0,
            retention_days: 7,
            workers: 1,
        },
        Some(sink.clone()),
    );
    for _ in 0..10 {
        if processor.process_batch().await.expect("outbox batch") == 0 {
            break;
        }
    }
    assert_eq!(
        handled.load(Ordering::SeqCst),
        2,
        "retried once, then parked"
    );
    let (processed, attempts, error): (Option<chrono::DateTime<Utc>>, i32, Option<String>) =
        sqlx::query_as(
            "SELECT processed_on_utc, attempt_count, error FROM users.outbox_messages WHERE id = $1",
        )
        .bind(env_id)
        .fetch_one(&app.pool)
        .await
        .unwrap();
    assert!(processed.is_none());
    assert_eq!(attempts, 2);
    assert!(error.as_deref().map(str::len).unwrap_or(0) <= 1900);
    let (unversioned_processed, unversioned_error): (
        Option<chrono::DateTime<Utc>>,
        Option<String>,
    ) = sqlx::query_as("SELECT processed_on_utc, error FROM users.outbox_messages WHERE id = $1")
        .bind(unversioned_id)
        .fetch_one(&app.pool)
        .await
        .unwrap();
    assert!(unversioned_processed.is_none());
    assert!(unversioned_error
        .unwrap_or_default()
        .contains("Unsupported"));

    // 5. Ready endpoint returns 503 Service Unavailable when pool is closed
    let (base, server_handle) = spawn_http_server(app.router.clone()).await;
    app.shutdown().await;
    app.pool.close().await;
    let unhealthy_resp = Client::new()
        .get(format!("{base}/ready"))
        .send()
        .await
        .expect("ready on closed pool");
    assert_eq!(unhealthy_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let unhealthy_json: Value = unhealthy_resp.json().await.unwrap();
    assert_eq!(unhealthy_json["status"], "Unhealthy");
    server_handle.abort();
}

/// How long an outbox test waits for something that must happen before it fails.
const OUTBOX_WAIT: Duration = Duration::from_secs(20);

/// Builds the app for its schemas, stops its own outbox workers and empties the Users outbox, so
/// only the processor a test starts claims rows there.
async fn app_with_idle_users_outbox(mut cfg: AppConfig) -> ModularMonolithApp {
    cfg.seed_demo_data = false;
    let app = build_app(cfg).await.expect("build app");
    app.shutdown().await;
    sqlx::query("DELETE FROM users.outbox_messages WHERE processed_on_utc IS NULL")
        .execute(&app.pool)
        .await
        .unwrap();
    app
}

/// Commits `count` Users outbox rows of `event_type`, one millisecond apart, and returns their ids
/// in outbox order.
async fn insert_users_outbox_rows(pool: &sqlx::PgPool, event_type: &str, count: i64) -> Vec<Uuid> {
    let first = Utc::now() - chrono::Duration::minutes(5);
    let events: Vec<DomainEventEnvelope> = (0..count)
        .map(|n| {
            DomainEventEnvelope::new(
                event_type,
                first + chrono::Duration::milliseconds(n),
                &json!({ "sequence": n }),
            )
        })
        .collect();
    let mut tx = pool.begin().await.unwrap();
    assert!(insert_outbox_events(&mut tx, "users", &events)
        .await
        .unwrap());
    tx.commit().await.unwrap();
    events.iter().map(|event| event.id).collect()
}

/// Waits until the workers committed the bookkeeping of every row in `ids`.
async fn wait_until_processed(pool: &sqlx::PgPool, ids: &[Uuid]) {
    let deadline = Instant::now() + OUTBOX_WAIT;
    loop {
        let pending: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM users.outbox_messages WHERE id = ANY($1) AND processed_on_utc IS NULL",
        )
        .bind(ids)
        .fetch_one(pool)
        .await
        .unwrap();
        if pending == 0 {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{pending} outbox rows are still pending"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn outbox_workers_of_one_module_dispatch_in_parallel_and_each_message_once() {
    const WORKERS: usize = 4;
    const MESSAGES: usize = 200;
    let Some(db_url) = test_db_url() else {
        return;
    };
    let _guard = DB_TEST_LOCK.lock().await;
    let mut cfg = default_test_config(db_url);
    // More than the pool allows: the host starts six workers per module instead (64 / (2 * 5)).
    cfg.outbox.workers = 64;
    let app = app_with_idle_users_outbox(cfg).await;

    let calls = Arc::new(AtomicUsize::new(0));
    let seen: Arc<Mutex<HashMap<Uuid, usize>>> = Arc::default();
    let handled = Arc::new(Semaphore::new(0));
    // The first call of every worker waits here for the others. A worker dispatches its batch one
    // message at a time, so the barrier only opens when all workers are dispatching at once.
    let all_dispatching = Arc::new(Barrier::new(WORKERS));
    let mut routes = OutboxRoutes::default();
    let (route_calls, route_seen, route_handled) =
        (Arc::clone(&calls), Arc::clone(&seen), Arc::clone(&handled));
    routes.on(
        "SyntheticParallelEvent",
        "ParallelHandler",
        move |id, _at, _ev: Value| {
            let (calls, seen, handled) = (
                Arc::clone(&route_calls),
                Arc::clone(&route_seen),
                Arc::clone(&route_handled),
            );
            let all_dispatching = Arc::clone(&all_dispatching);
            async move {
                if calls.fetch_add(1, Ordering::SeqCst) < WORKERS {
                    tokio::time::timeout(OUTBOX_WAIT, all_dispatching.wait())
                        .await
                        .map_err(|_| {
                            AppError::failure("Test.Outbox", "the workers did not overlap")
                        })?;
                }
                *seen.lock().unwrap().entry(id).or_default() += 1;
                handled.add_permits(1);
                Ok(())
            }
        },
    );
    let wakeup = OutboxWakeupSignal::new();
    let processor = Arc::new(OutboxProcessor::new(
        app.pool.clone(),
        "users",
        "UsersDbContext",
        routes,
        wakeup.clone(),
        OutboxOptions {
            max_attempts: 3,
            retry_delay_seconds: 0,
            retention_days: 7,
            workers: WORKERS,
        },
        None,
    ));
    let workers = processor.spawn();
    assert_eq!(workers.len(), WORKERS);

    // One commit pulses once: the woken worker claims a full batch and wakes the next one.
    let ids = insert_users_outbox_rows(&app.pool, "SyntheticParallelEvent", MESSAGES as i64).await;
    wakeup.pulse();
    let all_handled = tokio::time::timeout(OUTBOX_WAIT, handled.acquire_many(MESSAGES as u32))
        .await
        .expect("every message is handled");
    drop(all_handled);
    wait_until_processed(&app.pool, &ids).await;
    for worker in &workers {
        worker.abort();
    }

    let (retried, receipts): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM users.outbox_messages WHERE id = ANY($1) AND attempt_count > 0), \
                (SELECT COUNT(*) FROM users.outbox_message_consumers WHERE outbox_message_id = ANY($1))",
    )
    .bind(&ids)
    .fetch_one(&app.pool)
    .await
    .unwrap();
    assert_eq!(retried, 0);
    assert_eq!(receipts, MESSAGES as i64);
    assert_eq!(calls.load(Ordering::SeqCst), MESSAGES);
    app.pool.close().await;
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), MESSAGES);
    assert!(ids.iter().all(|id| seen.get(id) == Some(&1)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_outbox_worker_and_one_consumer_handle_events_in_outbox_order() {
    // More than two batches.
    const MESSAGES: usize = 60;
    let Some(db_url) = test_db_url() else {
        return;
    };
    let _guard = DB_TEST_LOCK.lock().await;
    let app = app_with_idle_users_outbox(default_test_config(db_url)).await;

    let runtime = create_event_bus(
        EventBusConfig {
            transport: EventBusTransport::InMemory,
            options: EventBusOptions {
                channel_capacity: 16,
                max_delivery_attempts: 1,
                initial_retry_delay_ms: 10,
                consumer_concurrency: 1,
            },
            rabbitmq: RabbitMqOptions::default(),
        },
        None,
    );
    let order: Arc<Mutex<Vec<Uuid>>> = Arc::default();
    let handled = Arc::new(Semaphore::new(0));
    let (subscriber_order, subscriber_handled) = (Arc::clone(&order), Arc::clone(&handled));
    runtime
        .subscriptions
        .subscribe::<UserRegisteredIntegrationEvent, _, _>(
            "test.ordered-user-registered",
            "Ordered",
            move |event| {
                let (order, handled) = (
                    Arc::clone(&subscriber_order),
                    Arc::clone(&subscriber_handled),
                );
                async move {
                    // Recorded after giving way, so two deliveries handled at once could swap.
                    tokio::task::yield_now().await;
                    order.lock().unwrap().push(event.id);
                    handled.add_permits(1);
                    Ok(())
                }
            },
        );
    runtime.bus.start().await.unwrap();

    let mut routes = OutboxRoutes::default();
    let bus = Arc::clone(&runtime.bus);
    routes.on(
        "SyntheticOrderedEvent",
        "OrderedHandler",
        move |id, occurred_on_utc, _ev: Value| {
            let bus = Arc::clone(&bus);
            async move {
                publish_integration_event(
                    bus.as_ref(),
                    &UserRegisteredIntegrationEvent {
                        id,
                        occurred_on_utc,
                        user_id: Uuid::now_v7(),
                        email: "ordered@example.com".into(),
                        first_name: "Or".into(),
                        last_name: "Dered".into(),
                    },
                )
                .await
            }
        },
    );
    let wakeup = OutboxWakeupSignal::new();
    let processor = Arc::new(OutboxProcessor::new(
        app.pool.clone(),
        "users",
        "UsersDbContext",
        routes,
        wakeup.clone(),
        OutboxOptions {
            max_attempts: 3,
            retry_delay_seconds: 0,
            retention_days: 7,
            workers: 1,
        },
        None,
    ));
    let workers = processor.spawn();
    assert_eq!(workers.len(), 1);

    let ids = insert_users_outbox_rows(&app.pool, "SyntheticOrderedEvent", MESSAGES as i64).await;
    wakeup.pulse();
    let all_handled = tokio::time::timeout(OUTBOX_WAIT, handled.acquire_many(MESSAGES as u32))
        .await
        .expect("every event is handled");
    drop(all_handled);
    wait_until_processed(&app.pool, &ids).await;
    workers[0].abort();
    runtime.bus.stop().await;
    app.pool.close().await;

    assert_eq!(*order.lock().unwrap(), ids);
}
