use crate::shipments::features::permissions::PERM_MANAGE_SHIPMENTS;
use crate::shipments::features::permissions::PERM_READ_SHIPMENTS;
use crate::shipments::ShipmentsModule;
use axum::extract::Extension;
use axum::extract::Query;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use chrono::DateTime;
use chrono::Utc;
use modular_monolith_common::database::where_clause;
use modular_monolith_common::domain::iso_utc;
use modular_monolith_common::domain::iso_utc_opt;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::{normalize_paging, PagedList};
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use serde::Deserialize;
use serde::Serialize;
use sqlx::{AssertSqlSafe, PgPool, Row};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentItemResponse {
    pub id: Uuid,
    pub product_id: Uuid,
    pub sku: String,
    pub product_name: String,
    pub quantity: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentResponse {
    pub id: Uuid,
    pub shipment_number: String,
    pub order_id: Uuid,
    pub order_number: String,
    pub recipient_name: String,
    pub shipping_street: String,
    pub shipping_city: String,
    pub shipping_country: String,
    pub shipping_postal_code: String,
    pub status: String,
    pub carrier: Option<String>,
    pub tracking_code: Option<String>,
    #[serde(with = "iso_utc")]
    pub created_at_utc: DateTime<Utc>,
    #[serde(with = "iso_utc_opt")]
    pub dispatched_at_utc: Option<DateTime<Utc>>,
    #[serde(with = "iso_utc_opt")]
    pub delivered_at_utc: Option<DateTime<Utc>>,
    pub items: Vec<ShipmentItemResponse>,
}

/// Joined after a shipment row source: its lines as one array per column, in SKU order, so a read
/// returns the shipment and its lines in one statement. No lines (or no page row) yields NULLs.
macro_rules! shipment_items_lateral {
    ($shipment_id:literal) => {
        concat!(
            "LEFT JOIN LATERAL (
                SELECT array_agg(si.id ORDER BY si.sku) AS item_ids,
                       array_agg(si.product_id ORDER BY si.sku) AS item_product_ids,
                       array_agg(si.sku ORDER BY si.sku) AS item_skus,
                       array_agg(si.product_name ORDER BY si.sku) AS item_product_names,
                       array_agg(si.quantity ORDER BY si.sku) AS item_quantities
                FROM shipments.shipment_items si
                WHERE si.shipment_id = ",
            $shipment_id,
            "
            ) i ON true"
        )
    };
}
pub(crate) use shipment_items_lateral;

/// The lines `shipment_items_lateral!` aggregated onto `row`.
pub(crate) fn shipment_items_from_row(row: &sqlx::postgres::PgRow) -> Vec<ShipmentItemResponse> {
    let ids: Option<Vec<Uuid>> = row.get("item_ids");
    let Some(ids) = ids else {
        return Vec::new();
    };
    let product_ids: Vec<Uuid> = row.get("item_product_ids");
    let skus: Vec<String> = row.get("item_skus");
    let product_names: Vec<String> = row.get("item_product_names");
    let quantities: Vec<i32> = row.get("item_quantities");
    ids.into_iter()
        .zip(product_ids)
        .zip(skus)
        .zip(product_names)
        .zip(quantities)
        .map(
            |((((id, product_id), sku), product_name), quantity)| ShipmentItemResponse {
                id,
                product_id,
                sku,
                product_name,
                quantity,
            },
        )
        .collect()
}

pub struct GetShipmentsHandler;

impl GetShipmentsHandler {
    pub async fn handle(
        pool: &PgPool,
        status: Option<&str>,
        owner: Option<uuid::Uuid>,
        page: Option<i32>,
        page_size: Option<i32>,
    ) -> AppResult<PagedList<ShipmentResponse>> {
        let clean_status = status.map(str::trim).filter(|s| !s.is_empty());
        let (page, page_size, offset) = normalize_paging(page, page_size);
        let mut filters = Vec::new();
        if clean_status.is_some() {
            filters.push("s.status = $1");
        }
        if owner.is_some() {
            filters.push("s.customer_id = $2");
        }
        let filter = where_clause(&filters);

        // The count, the page and its lines run on one connection: three statements in a row from the
        // pool would queue for a connection three times.
        let mut conn = pool
            .acquire()
            .await
            .map_err(|e| AppError::failure("Shipments.QueryError", e.to_string()))?;
        let count_sql = format!(
            r#"SELECT COUNT(*)
            FROM shipments.shipments s
            {filter}"#
        );
        let total_count: i64 = sqlx::query_scalar(AssertSqlSafe(count_sql))
            .bind(clean_status)
            .bind(owner)
            .fetch_one(&mut *conn)
            .await
            .map_err(|e| AppError::failure("Shipments.QueryError", e.to_string()))?;
        let total_count = i32::try_from(total_count).unwrap_or(i32::MAX);
        let page_sql = format!(
            r#"SELECT
                s.id,
                s.shipment_number,
                s.order_id,
                s.order_number,
                s.recipient_name,
                s.shipping_street,
                s.shipping_city,
                s.shipping_country,
                s.shipping_postal_code,
                s.status,
                s.carrier,
                s.tracking_code,
                s.created_at_utc,
                s.dispatched_at_utc,
                s.delivered_at_utc
            FROM shipments.shipments s
            {filter}
            ORDER BY s.created_at_utc DESC, s.id DESC
            LIMIT $3 OFFSET $4"#
        );
        let heads = sqlx::query(AssertSqlSafe(page_sql))
            .bind(clean_status)
            .bind(owner)
            .bind(i64::from(page_size))
            .bind(offset)
            .fetch_all(&mut *conn)
            .await
            .map_err(|e| AppError::failure("Shipments.QueryError", e.to_string()))?;

        if heads.is_empty() {
            return Ok(PagedList::new(Vec::new(), page, page_size, total_count));
        }

        let shipment_ids: Vec<Uuid> = heads.iter().map(|h| h.get("id")).collect();
        let item_rows = sqlx::query(
            r#"SELECT
                si.shipment_id,
                si.id,
                si.product_id,
                si.sku,
                si.product_name,
                si.quantity
            FROM shipments.shipment_items si
            WHERE si.shipment_id = ANY($1)
            ORDER BY si.sku ASC"#,
        )
        .bind(&shipment_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| AppError::failure("Shipments.QueryError", e.to_string()))?;
        drop(conn);

        let mut items_by_shipment: HashMap<Uuid, Vec<ShipmentItemResponse>> = HashMap::new();
        for r in item_rows {
            let parent_id: Uuid = r.get("shipment_id");
            items_by_shipment
                .entry(parent_id)
                .or_default()
                .push(ShipmentItemResponse {
                    id: r.get("id"),
                    product_id: r.get("product_id"),
                    sku: r.get("sku"),
                    product_name: r.get("product_name"),
                    quantity: r.get("quantity"),
                });
        }

        let shipments = heads
            .iter()
            .map(|h| {
                let id: Uuid = h.get("id");
                let items = items_by_shipment.remove(&id).unwrap_or_default();
                map_shipment_response(h, items)
            })
            .collect();
        Ok(PagedList::new(shipments, page, page_size, total_count))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShipmentsQueryParams {
    status: Option<String>,
    page: Option<i32>,
    page_size: Option<i32>,
}

pub(crate) async fn get_shipments(
    State(module): State<Arc<ShipmentsModule>>,
    auth: Option<Extension<AuthOutcome>>,
    Query(params): Query<ShipmentsQueryParams>,
) -> Response {
    let principal = match require_permission(auth.as_ref().map(|e| &e.0), PERM_READ_SHIPMENTS) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let owner = (!principal.has_permission(PERM_MANAGE_SHIPMENTS)).then_some(principal.user_id);
    match GetShipmentsHandler::handle(
        &module.pool,
        params.status.as_deref(),
        owner,
        params.page,
        params.page_size,
    )
    .await
    {
        Ok(list) => (StatusCode::OK, Json(list)).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) fn map_shipment_response(
    head: &sqlx::postgres::PgRow,
    items: Vec<ShipmentItemResponse>,
) -> ShipmentResponse {
    ShipmentResponse {
        id: head.get("id"),
        shipment_number: head.get("shipment_number"),
        order_id: head.get("order_id"),
        order_number: head.get("order_number"),
        recipient_name: head.get("recipient_name"),
        shipping_street: head.get("shipping_street"),
        shipping_city: head.get("shipping_city"),
        shipping_country: head.get("shipping_country"),
        shipping_postal_code: head.get("shipping_postal_code"),
        status: head.get("status"),
        carrier: head.get("carrier"),
        tracking_code: head.get("tracking_code"),
        created_at_utc: head.get("created_at_utc"),
        dispatched_at_utc: head.get("dispatched_at_utc"),
        delivered_at_utc: head.get("delivered_at_utc"),
        items,
    }
}
