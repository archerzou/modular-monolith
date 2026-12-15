//! Idempotent order placement, the cancel/dispatch race, message retention and the customer
//! permission set.

use chrono::Utc;
use modular_monolith_api::{build_app, ModularMonolithApp};
use modular_monolith_common::auth::permissions_cache_key;
use modular_monolith_common::event_bus::publish_integration_event;
use modular_monolith_common::kernel::Clock;
use modular_monolith_modules::catalog::features::update_product_price::UpdateProductPriceHandler;
use modular_monolith_modules::orders::contracts::{
    OrderCancelledIntegrationEvent, OrderLineItemContract, OrderPlacedIntegrationEvent,
};
use modular_monolith_modules::orders::features::mark_order_delivered::MarkOrderDeliveredHandler;
use modular_monolith_modules::orders::features::mark_order_shipped::MarkOrderShippedHandler;
use modular_monolith_modules::shipments::contracts::ShipmentDispatchedIntegrationEvent;
use modular_monolith_modules::shipments::features::cancel_shipment_by_order::CancelShipmentByOrderHandler;
use modular_monolith_modules::users::features::change_user_role::{
    ChangeUserRoleCommand, ChangeUserRoleHandler,
};
use reqwest::{Client, StatusCode};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use uuid::Uuid;

use super::{
    default_test_config, login, reset_all_schemas, spawn_http_server, test_db_url,
    wait_for_async_drain, DB_TEST_LOCK,
};

struct Harness {
    app: ModularMonolithApp,
    client: Client,
    base: String,
    catalog: String,
    warehouse: String,
    buyer: String,
    category_id: String,
}

impl Harness {
    async fn create_product(&self, stock: i32) -> Uuid {
        let suffix = &Uuid::now_v7().simple().to_string()[20..];
        let created: Value = self
            .client
            .post(format!("{}/api/catalog/products", self.base))
            .bearer_auth(&self.catalog)
            .json(&json!({
                "categoryId": self.category_id, "sku": format!("HRD-{suffix}"), "name": "Hardening",
                "unitPrice": 10, "currency": "USD", "weightGrams": 100, "publishImmediately": true,
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let id = Uuid::parse_str(created["productId"].as_str().unwrap()).unwrap();
        wait_for_async_drain(&self.app).await;
        let adjusted = self
            .client
            .put(format!("{}/api/inventory/stock/{id}/adjust", self.base))
            .bearer_auth(&self.warehouse)
            .json(
                &json!({"quantityDelta": stock, "reorderThreshold": 1, "reason": "Opening stock"}),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(adjusted.status(), StatusCode::NO_CONTENT);
        id
    }

    async fn place_order(
        &self,
        product_id: Uuid,
        key: Option<&str>,
        quantity: i32,
    ) -> (StatusCode, String) {
        let mut request = self
            .client
            .post(format!("{}/api/orders", self.base))
            .bearer_auth(&self.buyer)
            .json(&json!({
                "recipientName": "Dock", "shippingStreet": "1 Main", "shippingCity": "Austin",
                "shippingCountry": "USA", "shippingPostalCode": "78701",
                "items": [{"productId": product_id, "quantity": quantity}],
            }));
        if let Some(key) = key {
            request = request.header("Idempotency-Key", key);
        }
        let response = request.send().await.unwrap();
        let status = response.status();
        let body: Value = response.json().await.unwrap_or(Value::Null);
        (
            status,
            body["orderId"].as_str().unwrap_or_default().to_string(),
        )
    }

    async fn stock_of(&self, product_id: Uuid) -> (i64, i64) {
        let item: Value = self
            .client
            .get(format!("{}/api/inventory/stock/{product_id}", self.base))
            .bearer_auth(&self.warehouse)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        (
            item["quantityOnHand"].as_i64().unwrap(),
            item["quantityReserved"].as_i64().unwrap(),
        )
    }

    async fn publish<E: modular_monolith_common::event_bus::IntegrationEvent>(&self, event: &E) {
        publish_integration_event(self.app.event_bus.as_ref(), event)
            .await
            .expect("publish");
        wait_for_async_drain(&self.app).await;
    }
}

/// `PREFIX-yyyyMMdd-` followed by twelve uppercase hex digits.
fn is_business_number(value: &str, prefix: &str) -> bool {
    let Some(rest) = value.strip_prefix(prefix) else {
        return false;
    };
    let (date, token) = rest.split_at(rest.len().min(9));
    date.len() == 9
        && date[..8].bytes().all(|b| b.is_ascii_digit())
        && date.ends_with('-')
        && token.len() == 12
        && token
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b))
}

#[tokio::test]
async fn review_hardening() {
    let Some(db_url) = test_db_url() else {
        return;
    };
    let _guard = DB_TEST_LOCK.lock().await;
    let init_pool = modular_monolith_common::database::create_pg_pool(&db_url)
        .await
        .expect("connect test db");
    reset_all_schemas(&init_pool).await;
    init_pool.close().await;

    let app = build_app(default_test_config(db_url))
        .await
        .expect("build_app");
    let (base, server) = spawn_http_server(app.router.clone()).await;
    let client = Client::new();
    wait_for_async_drain(&app).await;
    let (catalog, _) = super::login(&client, &base, "catalog@example.com", "Demo!Catalog123").await;
    let (warehouse, _) = login(&client, &base, "warehouse@example.com", "Demo!Warehouse123").await;
    let (buyer, _) = login(&client, &base, "buyer@example.com", "Demo!Buyer123").await;
    let category: Value = client
        .post(format!("{base}/api/catalog/categories"))
        .bearer_auth(&catalog)
        .json(&json!({"slug": format!("hardening-{}", &Uuid::now_v7().simple().to_string()[20..]), "name": "Hardening"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let h = Harness {
        app,
        client,
        base,
        catalog,
        warehouse,
        buyer,
        category_id: category["categoryId"].as_str().unwrap().to_string(),
    };

    idempotency_key_returns_the_first_order(&h).await;
    cancel_is_refused_once_picking_starts(&h).await;
    dispatch_after_release_takes_only_on_hand_stock(&h).await;
    dispatch_handled_after_delivery_still_stores_carrier_and_tracking_code(&h).await;
    retention_purges_only_expired_messages(&h).await;
    commands_wait_for_a_concurrent_writer_and_see_its_change(&h).await;
    permission_lookup_faults_are_server_errors(&h).await;

    // Customers see their orders and shipments, not the warehouse ledger.
    let movements = h
        .client
        .get(format!("{}/api/inventory/movements", h.base))
        .bearer_auth(&h.buyer)
        .send()
        .await
        .unwrap();
    assert_eq!(movements.status(), StatusCode::FORBIDDEN);

    h.app.shutdown().await;
    server.abort();
    h.app.pool.close().await;
}

async fn idempotency_key_returns_the_first_order(h: &Harness) {
    let product_id = h.create_product(10).await;
    let key = format!("checkout-{}", Uuid::now_v7());
    let attempts = futures_join(h, product_id, &key).await;
    assert!(attempts
        .iter()
        .all(|(status, _)| *status == StatusCode::CREATED));
    assert!(
        attempts
            .iter()
            .all(|(_, id)| !id.is_empty() && *id == attempts[0].1),
        "expected one order for one key, got {attempts:?}"
    );
    let stored: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM orders.orders WHERE idempotency_key = $1")
            .bind(&key)
            .fetch_one(&h.app.pool)
            .await
            .unwrap();
    assert_eq!(stored, 1);

    let (status, other) = h
        .place_order(product_id, Some(&format!("{key}-2")), 1)
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_ne!(other, attempts[0].1);
    let (status, _) = h.place_order(product_id, Some(&"k".repeat(101)), 1).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let order: Value = h
        .client
        .get(format!("{}/api/orders/{}", h.base, attempts[0].1))
        .bearer_auth(&h.buyer)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let number = order["orderNumber"].as_str().unwrap();
    assert!(
        is_business_number(number, "ORD-"),
        "unexpected order number {number}"
    );
}

async fn futures_join(h: &Harness, product_id: Uuid, key: &str) -> Vec<(StatusCode, String)> {
    let (a, b, c, d) = tokio::join!(
        h.place_order(product_id, Some(key), 1),
        h.place_order(product_id, Some(key), 1),
        h.place_order(product_id, Some(key), 1),
        h.place_order(product_id, Some(key), 1),
    );
    vec![a, b, c, d]
}

async fn cancel_is_refused_once_picking_starts(h: &Harness) {
    let product_id = h.create_product(4).await;
    let (status, order_id) = h.place_order(product_id, None, 2).await;
    assert_eq!(status, StatusCode::CREATED);
    wait_for_async_drain(&h.app).await;

    let shipments: Value = h
        .client
        .get(format!("{}/api/shipments?pageSize=100", h.base))
        .bearer_auth(&h.warehouse)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let shipment = shipments["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["orderId"].as_str() == Some(order_id.as_str()))
        .expect("shipment for the order");
    let number = shipment["shipmentNumber"].as_str().unwrap();
    assert!(
        is_business_number(number, "SHP-"),
        "unexpected shipment number {number}"
    );
    let shipment_id = shipment["id"].as_str().unwrap().to_string();

    let picking = h
        .client
        .post(format!(
            "{}/api/shipments/{shipment_id}/start-picking",
            h.base
        ))
        .bearer_auth(&h.warehouse)
        .send()
        .await
        .unwrap();
    assert_eq!(picking.status(), StatusCode::NO_CONTENT);
    wait_for_async_drain(&h.app).await;

    let cancel = h
        .client
        .post(format!("{}/api/orders/{order_id}/cancel", h.base))
        .bearer_auth(&h.buyer)
        .json(&json!({"reason": "Changed my mind"}))
        .send()
        .await
        .unwrap();
    assert_eq!(cancel.status(), StatusCode::CONFLICT);
    let problem: Value = cancel.json().await.unwrap();
    assert_eq!(problem["title"], "Orders.FulfilmentStarted");

    let dispatch = h
        .client
        .post(format!("{}/api/shipments/{shipment_id}/dispatch", h.base))
        .bearer_auth(&h.warehouse)
        .json(&json!({"carrier": "DHL"}))
        .send()
        .await
        .unwrap();
    assert_eq!(dispatch.status(), StatusCode::NO_CONTENT);
    wait_for_async_drain(&h.app).await;
    assert_eq!(h.stock_of(product_id).await, (2, 0));
}

async fn dispatch_after_release_takes_only_on_hand_stock(h: &Harness) {
    let product_id = h.create_product(10).await;
    let placed = |order_id: Uuid, quantity: i32| OrderPlacedIntegrationEvent {
        id: Uuid::now_v7(),
        occurred_on_utc: Utc::now(),
        order_id,
        order_number: "ORD-RACE".into(),
        customer_id: Uuid::now_v7(),
        customer_name: "Race".into(),
        recipient_name: None,
        customer_email: "race@example.com".into(),
        shipping_street: "1 Main".into(),
        shipping_city: "Austin".into(),
        shipping_country: "USA".into(),
        shipping_postal_code: "78701".into(),
        items: vec![OrderLineItemContract {
            product_id,
            sku: "RACE".into(),
            product_name: "Race".into(),
            quantity,
            unit_price: Decimal::ONE,
        }],
    };
    let cancelled = Uuid::now_v7();
    h.publish(&placed(cancelled, 3)).await;
    h.publish(&placed(Uuid::now_v7(), 4)).await;
    h.publish(&OrderCancelledIntegrationEvent {
        id: Uuid::now_v7(),
        occurred_on_utc: Utc::now(),
        order_id: cancelled,
        order_number: "ORD-RACE".into(),
        reason: "late".into(),
    })
    .await;
    let mut dispatched = ShipmentDispatchedIntegrationEvent {
        id: Uuid::now_v7(),
        occurred_on_utc: Utc::now(),
        shipment_id: Uuid::now_v7(),
        shipment_number: "SHP-RACE".into(),
        order_id: cancelled,
        carrier: "DHL".into(),
        tracking_code: "TRK-RACE".into(),
    };
    h.publish(&dispatched).await;
    // A redelivered dispatch must not take the goods twice.
    dispatched.id = Uuid::now_v7();
    h.publish(&dispatched).await;
    assert_eq!(h.stock_of(product_id).await, (7, 4));
}

async fn dispatch_handled_after_delivery_still_stores_carrier_and_tracking_code(h: &Harness) {
    let product_id = h.create_product(2).await;
    let (status, order_id) = h.place_order(product_id, None, 1).await;
    assert_eq!(status, StatusCode::CREATED);
    wait_for_async_drain(&h.app).await;
    let order_id = Uuid::parse_str(&order_id).unwrap();
    let orders = &h.app.orders;
    let stored = || async {
        sqlx::query_as::<_, (String, Option<String>, Option<String>)>(
            "SELECT status, carrier, tracking_code FROM orders.orders WHERE id = $1",
        )
        .bind(order_id)
        .fetch_one(&h.app.pool)
        .await
        .unwrap()
    };
    assert_eq!(stored().await, ("Confirmed".to_string(), None, None));

    // shipment-delivered overtakes shipment-dispatched.
    MarkOrderDeliveredHandler::handle(&orders.db, &orders.clock, order_id)
        .await
        .expect("delivered");
    assert_eq!(stored().await, ("Delivered".to_string(), None, None));
    MarkOrderShippedHandler::handle(&orders.db, &orders.clock, order_id, "DHL", "TRK-LATE")
        .await
        .expect("dispatched after delivered");
    let delivered_with_carrier = (
        "Delivered".to_string(),
        Some("DHL".to_string()),
        Some("TRK-LATE".to_string()),
    );
    assert_eq!(stored().await, delivered_with_carrier);

    // A redelivered dispatch with other values changes nothing.
    MarkOrderShippedHandler::handle(&orders.db, &orders.clock, order_id, "UPS", "TRK-OTHER")
        .await
        .expect("redelivered dispatch");
    assert_eq!(stored().await, delivered_with_carrier);
}

async fn retention_purges_only_expired_messages(h: &Harness) {
    let pool = &h.app.pool;
    let ids: Vec<Uuid> = (0..5).map(|_| Uuid::now_v7()).collect();
    let (expired_outbox, fresh_outbox, pending, expired_inbox, fresh_inbox) =
        (ids[0], ids[1], ids[2], ids[3], ids[4]);
    let old = Utc::now() - chrono::Duration::days(30);
    sqlx::query(
        "INSERT INTO catalog.outbox_messages (id, type, content, occurred_on_utc, processed_on_utc, attempt_count)
         VALUES ($1, 't', '{}', $4, $4, 0), ($2, 't', '{}', now(), now(), 0), ($3, 't', '{}', $4, NULL, 10)",
    )
    .bind(expired_outbox)
    .bind(fresh_outbox)
    .bind(pending)
    .bind(old)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO catalog.outbox_message_consumers (outbox_message_id, name) VALUES ($1, 'c')",
    )
    .bind(expired_outbox)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO catalog.inbox_messages (id, type, content, occurred_on_utc, processed_on_utc)
         VALUES ($1, 't', '{}', $3, $3), ($2, 't', '{}', now(), now())",
    )
    .bind(expired_inbox)
    .bind(fresh_inbox)
    .bind(old)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO catalog.inbox_message_consumers (inbox_message_id, name) VALUES ($1, 'c')",
    )
    .bind(expired_inbox)
    .execute(pool)
    .await
    .unwrap();

    let purged = h.app.catalog.outbox().purge_expired().await.expect("purge");
    assert!(
        purged >= 2,
        "expected the two expired messages purged, got {purged}"
    );
    let remaining: i64 = sqlx::query_scalar(
        "SELECT
            (SELECT COUNT(*) FROM catalog.outbox_messages WHERE id = ANY($1)) +
            (SELECT COUNT(*) FROM catalog.inbox_messages WHERE id = ANY($1)) +
            (SELECT COUNT(*) FROM catalog.outbox_message_consumers WHERE outbox_message_id = ANY($1)) +
            (SELECT COUNT(*) FROM catalog.inbox_message_consumers WHERE inbox_message_id = ANY($1))",
    )
    .bind(&ids)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(remaining, 3, "only the fresh and pending messages stay");
    sqlx::query("DELETE FROM catalog.outbox_messages WHERE id = ANY($1)")
        .bind(vec![fresh_outbox, pending])
        .execute(pool)
        .await
        .unwrap();
}

/// Runs `command` while another transaction holds the row (after running `change` on it) and
/// commits only after a pause, so a command that loads without a lock would act on the old row.
async fn while_row_is_held<T>(
    h: &Harness,
    change: sqlx::query::Query<'_, sqlx::Postgres, sqlx::postgres::PgArguments>,
    command: impl std::future::Future<Output = T>,
) -> T {
    let mut held = h.app.pool.begin().await.unwrap();
    change.execute(&mut *held).await.unwrap();
    let (result, ()) = tokio::join!(command, async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        held.commit().await.unwrap();
    });
    result
}

async fn commands_wait_for_a_concurrent_writer_and_see_its_change(h: &Harness) {
    let clock = Clock::system();

    // A price update racing a discontinue never brings the product back to Active.
    let product_id = h.create_product(5).await;
    let repriced = while_row_is_held(
        h,
        sqlx::query("UPDATE catalog.products SET status = 'Discontinued' WHERE id = $1")
            .bind(product_id),
        UpdateProductPriceHandler::handle(&h.app.catalog.db, &clock, product_id, Decimal::TEN),
    )
    .await;
    assert_eq!(
        repriced.expect_err("discontinued meanwhile").code,
        "Catalog.ProductDiscontinued"
    );
    let status: String = sqlx::query_scalar("SELECT status FROM catalog.products WHERE id = $1")
        .bind(product_id)
        .fetch_one(&h.app.pool)
        .await
        .unwrap();
    assert_eq!(status, "Discontinued");

    // A cancellation racing a dispatch leaves the dispatched shipment alone.
    let product_id = h.create_product(5).await;
    let (status, order_id) = h.place_order(product_id, None, 1).await;
    assert_eq!(status, StatusCode::CREATED);
    wait_for_async_drain(&h.app).await;
    let order_id = Uuid::parse_str(&order_id).unwrap();
    while_row_is_held(
        h,
        sqlx::query(
            "UPDATE shipments.shipments SET status = 'Dispatched', carrier = 'DHL', tracking_code = 'RACE-1' WHERE order_id = $1",
        )
        .bind(order_id),
        CancelShipmentByOrderHandler::handle(&h.app.shipments.db, &clock, order_id),
    )
    .await
    .expect("cancel handled");
    let (status, carrier): (String, Option<String>) =
        sqlx::query_as("SELECT status, carrier FROM shipments.shipments WHERE order_id = $1")
            .bind(order_id)
            .fetch_one(&h.app.pool)
            .await
            .unwrap();
    assert_eq!(
        (status.as_str(), carrier.as_deref()),
        ("Dispatched", Some("DHL"))
    );

    // A role change racing a profile update keeps the new name.
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users.users (id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc) VALUES ($1, $2, 'Old', 'Name', '', $3, TRUE, now())",
    )
    .bind(user_id)
    .bind(format!("race-{}@example.com", user_id.simple()))
    .bind(user_id.to_string())
    .execute(&h.app.pool)
    .await
    .unwrap();
    while_row_is_held(
        h,
        sqlx::query("UPDATE users.users SET first_name = 'New' WHERE id = $1").bind(user_id),
        ChangeUserRoleHandler::handle(
            &h.app.users.db,
            &h.app.cache,
            ChangeUserRoleCommand {
                user_id,
                role_name: "WarehouseOperator".into(),
            },
        ),
    )
    .await
    .expect("role changed");
    let first_name: String = sqlx::query_scalar("SELECT first_name FROM users.users WHERE id = $1")
        .bind(user_id)
        .fetch_one(&h.app.pool)
        .await
        .unwrap();
    assert_eq!(first_name, "New");
    let roles: Vec<String> =
        sqlx::query_scalar("SELECT role_name FROM users.user_roles WHERE user_id = $1")
            .bind(user_id)
            .fetch_all(&h.app.pool)
            .await
            .unwrap();
    assert_eq!(roles, ["WarehouseOperator"]);
}

async fn permission_lookup_faults_are_server_errors(h: &Harness) {
    let (token, user_id) = login(&h.client, &h.base, "buyer@example.com", "Demo!Buyer123").await;
    let me = |token: String| {
        let request = h
            .client
            .get(format!("{}/api/users/me", h.base))
            .bearer_auth(token);
        async move { request.send().await.unwrap() }
    };

    h.app
        .cache
        .remove(&permissions_cache_key(&user_id.to_string()));
    sqlx::query("ALTER TABLE users.role_permissions RENAME TO zz_role_permissions_unavailable")
        .execute(&h.app.pool)
        .await
        .unwrap();
    let failed = me(token.clone()).await;
    sqlx::query("ALTER TABLE users.zz_role_permissions_unavailable RENAME TO role_permissions")
        .execute(&h.app.pool)
        .await
        .unwrap();
    // A valid token is not answered with 401 just because the database is unavailable.
    assert_eq!(failed.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        failed.json::<Value>().await.unwrap()["title"],
        "Server failure"
    );

    assert_eq!(me(token).await.status(), StatusCode::OK);
    let unknown = modular_monolith_common::auth::issue_hs512_jwt(
        &h.app.auth_config,
        Uuid::now_v7(),
        &Uuid::now_v7().to_string(),
        "nobody@example.com",
        &[],
    )
    .unwrap();
    assert_eq!(me(unknown).await.status(), StatusCode::UNAUTHORIZED);
}
