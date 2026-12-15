use crate::orders::domain::OrderErrors;
use crate::orders::features::permissions::PERM_MANAGE_ORDERS;
use crate::orders::features::permissions::PERM_READ_ORDERS;
use crate::orders::OrdersModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use chrono::DateTime;
use chrono::Utc;
use modular_monolith_common::domain::iso_utc;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::parse_uuid_param;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use modular_monolith_common::web::RawIdPath;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde::Serialize;
use sqlx::PgPool;
use sqlx::Row;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderItemResponse {
    pub id: Uuid,
    pub product_id: Uuid,
    pub sku: String,
    pub product_name: String,
    pub quantity: i32,
    #[serde(with = "rust_decimal::serde::float")]
    pub unit_price: Decimal,
    #[serde(with = "rust_decimal::serde::float")]
    pub line_total: Decimal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderResponse {
    pub id: Uuid,
    pub order_number: String,
    pub customer_id: Uuid,
    pub customer_name: String,
    pub customer_email: String,
    pub shipping_street: String,
    pub shipping_city: String,
    pub shipping_country: String,
    pub shipping_postal_code: String,
    pub currency: String,
    #[serde(with = "rust_decimal::serde::float")]
    pub total_amount: Decimal,
    pub status: String,
    pub carrier: Option<String>,
    pub tracking_code: Option<String>,
    pub rejection_reason: Option<String>,
    pub cancellation_reason: Option<String>,
    #[serde(with = "iso_utc")]
    pub created_at_utc: DateTime<Utc>,
    #[serde(with = "iso_utc")]
    pub updated_at_utc: DateTime<Utc>,
    pub items: Vec<OrderItemResponse>,
}

pub struct GetOrderByIdHandler;

impl GetOrderByIdHandler {
    pub async fn handle(
        pool: &PgPool,
        order_id: Uuid,
        owner: Option<Uuid>,
    ) -> AppResult<OrderResponse> {
        query_get_order_by_id(pool, order_id)
            .await?
            .filter(|order| owner.is_none_or(|id| id == order.customer_id))
            .ok_or_else(|| OrderErrors::not_found(order_id))
    }
}

pub(crate) async fn get_order_by_id(
    State(module): State<Arc<OrdersModule>>,
    auth: Option<Extension<AuthOutcome>>,
    axum::extract::Path(raw_id): RawIdPath,
) -> Response {
    let principal = match require_permission(auth.as_ref().map(|e| &e.0), PERM_READ_ORDERS) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let owner = (!principal.has_permission(PERM_MANAGE_ORDERS)).then_some(principal.user_id);
    let id = match parse_uuid_param(&raw_id, "id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match GetOrderByIdHandler::handle(&module.pool, id, owner).await {
        Ok(order) => (StatusCode::OK, Json(order)).into_response(),
        Err(err) => api_problem(err),
    }
}

/// Joined after an `o` (or `p`) row source: the order's lines as one array per column, in SKU
/// order, so a read returns the order and its lines in one statement and one round trip.
/// An order without lines (or a missing page row) yields NULL arrays.
macro_rules! order_items_lateral {
    ($order_id:literal) => {
        concat!(
            "LEFT JOIN LATERAL (
                SELECT array_agg(oi.id ORDER BY oi.sku) AS item_ids,
                       array_agg(oi.product_id ORDER BY oi.sku) AS item_product_ids,
                       array_agg(oi.sku ORDER BY oi.sku) AS item_skus,
                       array_agg(oi.product_name ORDER BY oi.sku) AS item_product_names,
                       array_agg(oi.quantity ORDER BY oi.sku) AS item_quantities,
                       array_agg(oi.unit_price ORDER BY oi.sku) AS item_unit_prices,
                       array_agg(oi.line_total ORDER BY oi.sku) AS item_line_totals
                FROM orders.order_items oi
                WHERE oi.order_id = ",
            $order_id,
            "
            ) i ON true"
        )
    };
}
pub(crate) use order_items_lateral;

/// The lines `order_items_lateral!` aggregated onto `row`.
pub(crate) fn order_items_from_row(row: &sqlx::postgres::PgRow) -> Vec<OrderItemResponse> {
    let ids: Option<Vec<Uuid>> = row.get("item_ids");
    let Some(ids) = ids else {
        return Vec::new();
    };
    let product_ids: Vec<Uuid> = row.get("item_product_ids");
    let skus: Vec<String> = row.get("item_skus");
    let product_names: Vec<String> = row.get("item_product_names");
    let quantities: Vec<i32> = row.get("item_quantities");
    let unit_prices: Vec<Decimal> = row.get("item_unit_prices");
    let line_totals: Vec<Decimal> = row.get("item_line_totals");
    ids.into_iter()
        .zip(product_ids)
        .zip(skus)
        .zip(product_names)
        .zip(quantities)
        .zip(unit_prices)
        .zip(line_totals)
        .map(
            |((((((id, product_id), sku), product_name), quantity), unit_price), line_total)| {
                OrderItemResponse {
                    id,
                    product_id,
                    sku,
                    product_name,
                    quantity,
                    unit_price,
                    line_total,
                }
            },
        )
        .collect()
}

pub(crate) async fn query_get_order_by_id(
    pool: &PgPool,
    order_id: Uuid,
) -> AppResult<Option<OrderResponse>> {
    let row = sqlx::query(concat!(
        r#"SELECT
            o.id,
            o.order_number,
            o.customer_id,
            o.customer_name,
            o.customer_email,
            o.shipping_street,
            o.shipping_city,
            o.shipping_country,
            o.shipping_postal_code,
            o.currency,
            o.total_amount,
            o.status,
            o.carrier,
            o.tracking_code,
            o.rejection_reason,
            o.cancellation_reason,
            o.created_at_utc,
            o.updated_at_utc,
            i.*
        FROM orders.orders o
        "#,
        order_items_lateral!("o.id"),
        r#"
        WHERE o.id = $1"#
    ))
    .bind(order_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| AppError::failure("Orders.QueryError", e.to_string()))?;

    Ok(row.map(|row| map_order_response(&row, order_items_from_row(&row))))
}

pub(crate) fn map_order_response(
    head: &sqlx::postgres::PgRow,
    items: Vec<OrderItemResponse>,
) -> OrderResponse {
    OrderResponse {
        id: head.get("id"),
        order_number: head.get("order_number"),
        customer_id: head.get("customer_id"),
        customer_name: head.get("customer_name"),
        customer_email: head.get("customer_email"),
        shipping_street: head.get("shipping_street"),
        shipping_city: head.get("shipping_city"),
        shipping_country: head.get("shipping_country"),
        shipping_postal_code: head.get("shipping_postal_code"),
        currency: head.get("currency"),
        total_amount: head.get("total_amount"),
        status: head.get("status"),
        carrier: head.get("carrier"),
        tracking_code: head.get("tracking_code"),
        rejection_reason: head.get("rejection_reason"),
        cancellation_reason: head.get("cancellation_reason"),
        created_at_utc: head.get("created_at_utc"),
        updated_at_utc: head.get("updated_at_utc"),
        items,
    }
}
