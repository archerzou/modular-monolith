use crate::catalog::contracts::CatalogPublicApi;
use crate::orders::contracts::OrderLineItemContract;
use crate::orders::contracts::OrderPlacedIntegrationEvent;
use crate::orders::database::OrdersDb;
use crate::orders::domain::Customer;
use crate::orders::domain::Order;
use crate::orders::domain::OrderErrors;
use crate::orders::domain::OrderLineSnapshot;
use crate::orders::domain::OrderPlacedDomainEvent;
use crate::orders::features::permissions::PERM_CREATE_ORDERS;
use crate::orders::OrdersModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::header;
use axum::http::HeaderMap;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use chrono::DateTime;
use chrono::Utc;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::event_bus::publish_integration_event;
use modular_monolith_common::event_bus::EventBus;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::kernel::Validator;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::null_as_empty;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::ApiJson;
use modular_monolith_common::web::AuthOutcome;
use serde::Deserialize;
use std::collections::hash_map::Entry;
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct PlaceOrderLineRequest {
    pub product_id: Uuid,
    pub quantity: i32,
}

#[derive(Debug, Clone)]
pub struct PlaceOrderCommand {
    pub customer_id: Uuid,
    pub fallback_email: Option<String>,
    pub recipient_name: Option<String>,
    pub shipping_street: String,
    pub shipping_city: String,
    pub shipping_country: String,
    pub shipping_postal_code: String,
    pub items: Vec<PlaceOrderLineRequest>,
    pub idempotency_key: Option<String>,
}

/// The most line items one order may carry.
pub const MAX_ORDER_LINES: usize = 100;

pub struct PlaceOrderHandler;

impl PlaceOrderHandler {
    pub async fn handle(
        db: &OrdersDb,
        catalog_public_api: &dyn CatalogPublicApi,
        clock: &Clock,
        cmd: PlaceOrderCommand,
    ) -> AppResult<Uuid> {
        let mut v = Validator::new();
        v.not_nil_uuid(cmd.customer_id, "CustomerId");
        v.max_len(
            cmd.recipient_name.as_deref().unwrap_or_default().trim(),
            200,
            "RecipientName",
        );
        let idempotency_key = cmd
            .idempotency_key
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty());
        v.max_len(idempotency_key.unwrap_or_default(), 100, "IdempotencyKey");
        v.not_empty(&cmd.shipping_street, "ShippingStreet");
        v.max_len(&cmd.shipping_street, 250, "ShippingStreet");
        v.not_empty(&cmd.shipping_city, "ShippingCity");
        v.max_len(&cmd.shipping_city, 100, "ShippingCity");
        v.not_empty(&cmd.shipping_country, "ShippingCountry");
        v.max_len(&cmd.shipping_country, 100, "ShippingCountry");
        v.not_empty(&cmd.shipping_postal_code, "ShippingPostalCode");
        v.max_len(&cmd.shipping_postal_code, 30, "ShippingPostalCode");
        v.check(
            !cmd.items.is_empty(),
            "Items.NotEmpty",
            "'Items' must contain at least one line item.",
        );
        v.check(
            cmd.items.len() <= MAX_ORDER_LINES,
            "Items.MaxLength",
            "'Items' must not contain more than 100 line items.",
        );
        for (idx, line) in cmd.items.iter().enumerate() {
            v.check(
                !line.product_id.is_nil(),
                &format!("Items[{idx}].ProductId.NotEmpty"),
                "Line item ProductId must not be empty.",
            );
            v.check(
                line.quantity > 0,
                &format!("Items[{idx}].Quantity.GreaterThan"),
                "Line item Quantity must be greater than 0.",
            );
            v.check(
                line.quantity <= 10_000,
                &format!("Items[{idx}].Quantity.LessThanOrEqual"),
                "Line item Quantity must be less than or equal to 10000.",
            );
        }
        v.finish()?;

        // A retried request with the same key gets the order the first attempt placed.
        if let Some(key) = idempotency_key {
            if let Some(existing) = db
                .find_order_id_by_idempotency_key(cmd.customer_id, key)
                .await?
            {
                return Ok(existing);
            }
        }

        let utc_now = clock.utc_now();

        let mut new_customer_to_insert: Option<Customer> = None;
        let customer = match db.get_customer_by_id(cmd.customer_id).await? {
            Some(existing) => existing,
            None => {
                let fallback_email = cmd
                    .fallback_email
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| OrderErrors::customer_not_found(cmd.customer_id))?;

                let fallback_name = cmd
                    .recipient_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| fallback_email.split('@').next().unwrap_or("Customer"));

                let created =
                    Customer::create(cmd.customer_id, fallback_email, fallback_name, "", utc_now);
                new_customer_to_insert = Some(created.clone());
                created
            }
        };

        // Consolidate duplicate product_id lines while preserving request order. The line cap and
        // the per-line quantity cap keep the merged quantity far inside i32.
        let mut consolidated: Vec<PlaceOrderLineRequest> = Vec::with_capacity(cmd.items.len());
        let mut index_by_product: HashMap<Uuid, usize> = HashMap::with_capacity(cmd.items.len());
        for item in &cmd.items {
            match index_by_product.entry(item.product_id) {
                Entry::Occupied(index) => consolidated[*index.get()].quantity += item.quantity,
                Entry::Vacant(slot) => {
                    slot.insert(consolidated.len());
                    consolidated.push(PlaceOrderLineRequest {
                        product_id: item.product_id,
                        quantity: item.quantity,
                    });
                }
            }
        }

        let product_ids: Vec<Uuid> = consolidated.iter().map(|l| l.product_id).collect();
        let active_products = catalog_public_api
            .get_active_products_by_ids(&product_ids)
            .await?;

        let mut snapshots = Vec::with_capacity(consolidated.len());
        let mut order_currency: Option<String> = None;

        for requested in &consolidated {
            let Some(product) = active_products.get(&requested.product_id) else {
                return Err(OrderErrors::product_unavailable(requested.product_id));
            };
            match &order_currency {
                None => order_currency = Some(product.currency.clone()),
                Some(curr) => {
                    if !curr.eq_ignore_ascii_case(&product.currency) {
                        return Err(OrderErrors::mixed_currencies());
                    }
                }
            }
            snapshots.push(OrderLineSnapshot {
                product_id: product.product_id,
                sku: product.sku.clone(),
                product_name: product.name.clone(),
                quantity: requested.quantity,
                unit_price: product.unit_price,
            });
        }

        let mut order = Order::create(
            customer.id,
            &customer.full_name(),
            cmd.recipient_name.as_deref(),
            &customer.email,
            &cmd.shipping_street,
            &cmd.shipping_city,
            &cmd.shipping_country,
            &cmd.shipping_postal_code,
            order_currency.as_deref().unwrap_or("USD"),
            snapshots,
            idempotency_key,
            utc_now,
        )?;

        let events = order.take_domain_events();
        match db
            .insert_order(new_customer_to_insert.as_ref(), &order, &events)
            .await
        {
            Ok(()) => Ok(order.id),
            Err(err) if err.code == "Orders.IdempotencyKeyConflict" => {
                // A concurrent retry with the same key placed the order first.
                let key = idempotency_key.unwrap_or_default();
                db.find_order_id_by_idempotency_key(cmd.customer_id, key)
                    .await?
                    .ok_or(err)
            }
            Err(err) => Err(err),
        }
    }
}

pub struct OrderPlacedDomainEventHandler;

impl OrderPlacedDomainEventHandler {
    pub async fn handle(
        event_bus: &dyn EventBus,
        event_id: Uuid,
        occurred_on_utc: DateTime<Utc>,
        ev: OrderPlacedDomainEvent,
    ) -> AppResult<()> {
        let items = ev
            .items
            .into_iter()
            .map(|i| OrderLineItemContract {
                product_id: i.product_id,
                sku: i.sku,
                product_name: i.product_name,
                quantity: i.quantity,
                unit_price: i.unit_price,
            })
            .collect();
        publish_integration_event(
            event_bus,
            &OrderPlacedIntegrationEvent {
                id: event_id,
                occurred_on_utc,
                order_id: ev.order_id,
                order_number: ev.order_number,
                customer_id: ev.customer_id,
                customer_name: ev.customer_name,
                recipient_name: ev.recipient_name,
                customer_email: ev.customer_email,
                shipping_street: ev.shipping_street,
                shipping_city: ev.shipping_city,
                shipping_country: ev.shipping_country,
                shipping_postal_code: ev.shipping_postal_code,
                items,
            },
        )
        .await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrderLineInput {
    #[serde(default)]
    product_id: Uuid,
    #[serde(default)]
    quantity: i32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlaceOrderRequest {
    recipient_name: Option<String>,
    #[serde(default, deserialize_with = "null_as_empty")]
    shipping_street: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    shipping_city: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    shipping_country: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    shipping_postal_code: String,
    #[serde(default)]
    items: Vec<OrderLineInput>,
}

pub(crate) async fn place_order(
    State(module): State<Arc<OrdersModule>>,
    auth: Option<Extension<AuthOutcome>>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<PlaceOrderRequest>,
) -> Response {
    let principal = match require_permission(auth.as_ref().map(|e| &e.0), PERM_CREATE_ORDERS) {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    let lines = req
        .items
        .into_iter()
        .map(|i| PlaceOrderLineRequest {
            product_id: i.product_id,
            quantity: i.quantity,
        })
        .collect();

    match PlaceOrderHandler::handle(
        &module.db,
        module.catalog_public_api.as_ref(),
        &module.clock,
        PlaceOrderCommand {
            customer_id: principal.user_id,
            fallback_email: principal.email.clone(),
            recipient_name: req.recipient_name,
            shipping_street: req.shipping_street,
            shipping_city: req.shipping_city,
            shipping_country: req.shipping_country,
            shipping_postal_code: req.shipping_postal_code,
            items: lines,
            idempotency_key: headers
                .get("Idempotency-Key")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string),
        },
    )
    .await
    {
        Ok(order_id) => (
            StatusCode::CREATED,
            [(header::LOCATION, format!("/api/orders/{order_id}"))],
            Json(serde_json::json!({ "orderId": order_id })),
        )
            .into_response(),
        Err(err) => api_problem(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::contracts::ProductSnapshot;
    use modular_monolith_common::database::OutboxWakeupSignal;
    use modular_monolith_common::domain::ErrorType;
    use std::collections::HashMap;

    struct UnusedCatalog;

    #[async_trait::async_trait]
    impl CatalogPublicApi for UnusedCatalog {
        async fn get_active_products_by_ids(
            &self,
            _product_ids: &[Uuid],
        ) -> AppResult<HashMap<Uuid, ProductSnapshot>> {
            panic!("validation must refuse the order before the catalog is read");
        }
    }

    #[tokio::test]
    async fn an_order_with_more_than_the_maximum_lines_is_refused() {
        let db = OrdersDb {
            pool: sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://unused@127.0.0.1:1/unused")
                .expect("lazy pool"),
            wakeup: OutboxWakeupSignal::new(),
        };
        let cmd = PlaceOrderCommand {
            customer_id: Uuid::now_v7(),
            fallback_email: None,
            recipient_name: None,
            shipping_street: "1 Main St".into(),
            shipping_city: "Springfield".into(),
            shipping_country: "US".into(),
            shipping_postal_code: "12345".into(),
            items: (0..=MAX_ORDER_LINES)
                .map(|_| PlaceOrderLineRequest {
                    product_id: Uuid::now_v7(),
                    quantity: 1,
                })
                .collect(),
            idempotency_key: None,
        };

        let error = PlaceOrderHandler::handle(&db, &UnusedCatalog, &Clock::system(), cmd)
            .await
            .expect_err("too many lines");
        assert_eq!(error.error_type, ErrorType::Validation);
        assert!(error
            .validation_errors
            .iter()
            .any(|issue| issue.code == "Items.MaxLength"));
    }
}
