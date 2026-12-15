//! The Inventory stock projection and the Orders customer projection end in the same state
//! whichever order their events are handled in.

use chrono::{DateTime, Duration, TimeZone, Utc};
use modular_monolith_api::{build_app, ModularMonolithApp};
use modular_monolith_modules::catalog::features::create_category::{
    CreateCategoryCommand, CreateCategoryHandler,
};
use modular_monolith_modules::catalog::features::create_product::{
    CreateProductCommand, CreateProductHandler,
};
use modular_monolith_modules::inventory::features::mark_stock_discontinued::MarkStockDiscontinuedHandler;
use modular_monolith_modules::inventory::features::provision_stock_item::ProvisionStockItemHandler;
use modular_monolith_modules::orders::features::place_order::{
    PlaceOrderCommand, PlaceOrderHandler, PlaceOrderLineRequest,
};
use modular_monolith_modules::orders::features::update_customer_profile::UserProfileUpdatedIntegrationEventHandler;
use modular_monolith_modules::orders::features::upsert_customer::UserRegisteredIntegrationEventHandler;
use modular_monolith_modules::users::contracts::{
    UserProfileUpdatedIntegrationEvent, UserRegisteredIntegrationEvent,
};
use modular_monolith_modules::users::features::register_user::{
    RegisterUserCommand, RegisterUserHandler,
};
use modular_monolith_modules::users::features::update_user_profile::{
    UpdateUserProfileCommand, UpdateUserProfileHandler,
};
use rust_decimal::Decimal;
use serde_json::Value;
use uuid::Uuid;

use super::{default_test_config, test_db_url, wait_for_async_drain, DB_TEST_LOCK};

#[tokio::test]
async fn projections_end_in_the_same_state_whichever_order_their_events_are_handled_in() {
    let Some(db_url) = test_db_url() else {
        return;
    };
    let _guard = DB_TEST_LOCK.lock().await;
    let mut cfg = default_test_config(db_url);
    cfg.seed_demo_data = false;
    let app = build_app(cfg).await.expect("build app");

    discontinued_before_published_provisions_a_discontinued_stock_item(&app).await;
    repeated_product_events_keep_one_discontinued_stock_item(&app).await;
    published_and_discontinued_handled_at_once_always_end_discontinued(&app).await;

    profile_update_after_registration_wins(&app).await;
    profile_update_before_registration_creates_the_customer_and_wins(&app).await;
    older_profile_update_does_not_replace_a_newer_one(&app).await;
    registration_replaces_the_placement_fallback_customer(&app).await;
    a_redelivered_user_event_changes_nothing(&app).await;
    profile_update_event_carries_the_email_to_the_customer_projection(&app).await;

    app.shutdown().await;
    app.pool.close().await;
}

/// What the stock item of a product looks like: on hand, reserved, reorder threshold, flag.
type StockState = (i32, i32, i32, bool);
/// The movements of a product: type, quantity, reference.
type Movements = Vec<(String, i32, String)>;

async fn stock_state(app: &ModularMonolithApp, product_id: Uuid) -> (Vec<StockState>, Movements) {
    let items = sqlx::query_as(
        "SELECT quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued
         FROM inventory.stock_items WHERE product_id = $1",
    )
    .bind(product_id)
    .fetch_all(&app.pool)
    .await
    .unwrap();
    let movements = sqlx::query_as(
        "SELECT movement_type, quantity_delta, reference
         FROM inventory.stock_movements WHERE product_id = $1",
    )
    .bind(product_id)
    .fetch_all(&app.pool)
    .await
    .unwrap();
    (items, movements)
}

async fn publish(app: &ModularMonolithApp, product_id: Uuid) {
    ProvisionStockItemHandler::handle(
        &app.inventory.db,
        &app.inventory.clock,
        product_id,
        &format!("AO-{}", &product_id.simple().to_string()[20..]),
        "Any Order Item",
        4,
        1,
    )
    .await
    .expect("product-published handled");
}

async fn discontinue(app: &ModularMonolithApp, product_id: Uuid) {
    MarkStockDiscontinuedHandler::handle(&app.inventory.db, &app.inventory.clock, product_id)
        .await
        .expect("product-discontinued handled");
}

async fn discontinued_before_published_provisions_a_discontinued_stock_item(
    app: &ModularMonolithApp,
) {
    let in_order = Uuid::now_v7();
    publish(app, in_order).await;
    discontinue(app, in_order).await;

    let swapped = Uuid::now_v7();
    discontinue(app, swapped).await;
    assert!(stock_state(app, swapped).await.0.is_empty());
    publish(app, swapped).await;

    let expected = (
        vec![(4, 0, 1, true)],
        vec![("InitialStock".to_string(), 4, "Opening stock".to_string())],
    );
    assert_eq!(stock_state(app, in_order).await, expected);
    assert_eq!(stock_state(app, swapped).await, expected);
}

async fn repeated_product_events_keep_one_discontinued_stock_item(app: &ModularMonolithApp) {
    let product_id = Uuid::now_v7();
    discontinue(app, product_id).await;
    discontinue(app, product_id).await;
    publish(app, product_id).await;
    publish(app, product_id).await;
    discontinue(app, product_id).await;

    let (items, movements) = stock_state(app, product_id).await;
    assert_eq!(items, vec![(4, 0, 1, true)]);
    assert_eq!(movements.len(), 1);
    let tombstones: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM inventory.discontinued_products WHERE product_id = $1",
    )
    .bind(product_id)
    .fetch_one(&app.pool)
    .await
    .unwrap();
    assert_eq!(tombstones, 1);
}

async fn published_and_discontinued_handled_at_once_always_end_discontinued(
    app: &ModularMonolithApp,
) {
    let product_ids: Vec<Uuid> = (0..12).map(|_| Uuid::now_v7()).collect();
    for &product_id in &product_ids {
        tokio::join!(publish(app, product_id), discontinue(app, product_id));
    }

    for product_id in product_ids {
        let (items, movements) = stock_state(app, product_id).await;
        assert_eq!(items, vec![(4, 0, 1, true)]);
        assert_eq!(movements.len(), 1);
    }
}

fn at(seconds: i64) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 3, 1, 12, 0, 0).unwrap() + Duration::seconds(seconds)
}

fn registered(
    user_id: Uuid,
    email: &str,
    name: (&str, &str),
    occurred_on_utc: DateTime<Utc>,
) -> UserRegisteredIntegrationEvent {
    UserRegisteredIntegrationEvent {
        id: Uuid::now_v7(),
        occurred_on_utc,
        user_id,
        email: email.into(),
        first_name: name.0.into(),
        last_name: name.1.into(),
    }
}

fn profile_updated(
    user_id: Uuid,
    email: &str,
    name: (&str, &str),
    occurred_on_utc: DateTime<Utc>,
) -> UserProfileUpdatedIntegrationEvent {
    UserProfileUpdatedIntegrationEvent {
        id: Uuid::now_v7(),
        occurred_on_utc,
        user_id,
        email: email.into(),
        first_name: name.0.into(),
        last_name: name.1.into(),
    }
}

async fn handle_registered(app: &ModularMonolithApp, event: &UserRegisteredIntegrationEvent) {
    UserRegisteredIntegrationEventHandler::handle(&app.orders.db, &app.orders.clock, event.clone())
        .await
        .expect("user-registered handled");
}

async fn handle_profile_updated(
    app: &ModularMonolithApp,
    event: &UserProfileUpdatedIntegrationEvent,
) {
    UserProfileUpdatedIntegrationEventHandler::handle(
        &app.orders.db,
        &app.orders.clock,
        event.clone(),
    )
    .await
    .expect("user-profile-updated handled");
}

/// The customer row: email, first name, last name, profile timestamp.
type CustomerRow = (String, String, String, Option<DateTime<Utc>>);

async fn customer(app: &ModularMonolithApp, id: Uuid) -> Option<CustomerRow> {
    sqlx::query_as(
        "SELECT email, first_name, last_name, profile_updated_at_utc
         FROM orders.customers WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&app.pool)
    .await
    .unwrap()
}

fn row(email: &str, name: (&str, &str), profile: Option<DateTime<Utc>>) -> Option<CustomerRow> {
    Some((email.into(), name.0.into(), name.1.into(), profile))
}

async fn profile_update_after_registration_wins(app: &ModularMonolithApp) {
    let id = Uuid::now_v7();
    handle_registered(app, &registered(id, "in@order.io", ("Ada", "Old"), at(1))).await;
    assert_eq!(
        customer(app, id).await,
        row("in@order.io", ("Ada", "Old"), Some(at(1)))
    );
    handle_profile_updated(
        app,
        &profile_updated(id, "in@order.io", ("Ada", "New"), at(2)),
    )
    .await;
    assert_eq!(
        customer(app, id).await,
        row("in@order.io", ("Ada", "New"), Some(at(2)))
    );
}

async fn profile_update_before_registration_creates_the_customer_and_wins(
    app: &ModularMonolithApp,
) {
    let id = Uuid::now_v7();
    handle_profile_updated(
        app,
        &profile_updated(id, " Swapped@Order.IO ", (" Ada ", " New "), at(2)),
    )
    .await;
    let expected = row("swapped@order.io", ("Ada", "New"), Some(at(2)));
    assert_eq!(customer(app, id).await, expected);

    handle_registered(
        app,
        &registered(id, "swapped@order.io", ("Ada", "Old"), at(1)),
    )
    .await;
    assert_eq!(customer(app, id).await, expected);
}

async fn older_profile_update_does_not_replace_a_newer_one(app: &ModularMonolithApp) {
    let id = Uuid::now_v7();
    handle_registered(
        app,
        &registered(id, "two@updates.io", ("Ada", "One"), at(1)),
    )
    .await;
    handle_profile_updated(
        app,
        &profile_updated(id, "two@updates.io", ("Ada", "Three"), at(3)),
    )
    .await;
    handle_profile_updated(
        app,
        &profile_updated(id, "two@updates.io", ("Ada", "Two"), at(2)),
    )
    .await;
    assert_eq!(
        customer(app, id).await,
        row("two@updates.io", ("Ada", "Three"), Some(at(3)))
    );
}

async fn registration_replaces_the_placement_fallback_customer(app: &ModularMonolithApp) {
    let category_id = CreateCategoryHandler::handle(
        &app.catalog.db,
        &app.catalog.clock,
        CreateCategoryCommand {
            slug: format!("any-order-{}", Uuid::now_v7().simple()),
            name: "Any Order".into(),
            description: "Desc".into(),
        },
    )
    .await
    .expect("category");
    let product_id = CreateProductHandler::handle(
        &app.catalog.db,
        &app.catalog.clock,
        CreateProductCommand {
            category_id,
            sku: format!("ANY-{}", &Uuid::now_v7().simple().to_string()[24..]),
            name: "Any Order Product".into(),
            description: "Desc".into(),
            unit_price: Decimal::new(1000, 2),
            currency: "USD".into(),
            weight_grams: 100,
            publish_immediately: true,
        },
    )
    .await
    .expect("product");

    let id = Uuid::now_v7();
    PlaceOrderHandler::handle(
        &app.orders.db,
        app.orders.catalog_public_api.as_ref(),
        &app.orders.clock,
        PlaceOrderCommand {
            customer_id: id,
            fallback_email: Some("fallback@order.io".into()),
            recipient_name: None,
            shipping_street: "1 Main".into(),
            shipping_city: "Austin".into(),
            shipping_country: "USA".into(),
            shipping_postal_code: "78701".into(),
            items: vec![PlaceOrderLineRequest {
                product_id,
                quantity: 1,
            }],
            idempotency_key: None,
        },
    )
    .await
    .expect("order placed for a customer Orders has not seen yet");
    assert_eq!(
        customer(app, id).await,
        row("fallback@order.io", ("fallback", ""), None)
    );

    handle_registered(
        app,
        &registered(id, "fallback@order.io", ("Ada", "Real"), at(1)),
    )
    .await;
    assert_eq!(
        customer(app, id).await,
        row("fallback@order.io", ("Ada", "Real"), Some(at(1)))
    );
}

async fn a_redelivered_user_event_changes_nothing(app: &ModularMonolithApp) {
    let id = Uuid::now_v7();
    let registration = registered(id, "twice@order.io", ("Ada", "Once"), at(1));
    handle_registered(app, &registration).await;
    handle_registered(app, &registration).await;
    assert_eq!(
        customer(app, id).await,
        row("twice@order.io", ("Ada", "Once"), Some(at(1)))
    );

    let update = profile_updated(id, "twice@order.io", ("Ada", "Twice"), at(2));
    handle_profile_updated(app, &update).await;
    handle_profile_updated(app, &update).await;
    handle_registered(app, &registration).await;
    assert_eq!(
        customer(app, id).await,
        row("twice@order.io", ("Ada", "Twice"), Some(at(2)))
    );
}

/// The real path: the Users use case, its outbox, the bus and the Orders inbox.
async fn profile_update_event_carries_the_email_to_the_customer_projection(
    app: &ModularMonolithApp,
) {
    let email = format!("carried-{}@example.com", Uuid::now_v7().simple());
    let user_id = RegisterUserHandler::handle(
        &app.users.db,
        &app.users.clock,
        RegisterUserCommand {
            email: email.clone(),
            password: "Password!123".into(),
            first_name: "Carried".into(),
            last_name: "Before".into(),
        },
    )
    .await
    .expect("registered");
    UpdateUserProfileHandler::handle(
        &app.users.db,
        &app.users.clock,
        UpdateUserProfileCommand {
            user_id,
            first_name: "Carried".into(),
            last_name: "After".into(),
        },
    )
    .await
    .expect("profile updated");

    let (content, occurred_on_utc): (Value, DateTime<Utc>) = sqlx::query_as(
        "SELECT content, occurred_on_utc FROM users.outbox_messages
         WHERE type LIKE 'UserProfileUpdatedDomainEvent%' AND content ->> 'userId' = $1",
    )
    .bind(user_id.to_string())
    .fetch_one(&app.pool)
    .await
    .expect("one profile-updated outbox row");
    assert_eq!(content["email"], email.as_str());

    wait_for_async_drain(app).await;
    assert_eq!(
        customer(app, user_id).await,
        row(&email, ("Carried", "After"), Some(occurred_on_utc))
    );

    let unknown_user = UpdateUserProfileHandler::handle(
        &app.users.db,
        &app.users.clock,
        UpdateUserProfileCommand {
            user_id: Uuid::now_v7(),
            first_name: "No".into(),
            last_name: "One".into(),
        },
    )
    .await;
    assert_eq!(unknown_user.unwrap_err().code, "Users.NotFound");
}
