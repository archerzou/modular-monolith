use crate::inventory::features::permissions::PERM_MODIFY_INVENTORY;
use crate::inventory::InventoryModule;
use axum::extract::Extension;
use axum::extract::Query;
use axum::extract::State;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use chrono::DateTime;
use chrono::Utc;
use modular_monolith_common::domain::iso_utc;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::{normalize_paging, PagedList};
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use serde::Deserialize;
use serde::Serialize;
use sqlx::PgPool;
use sqlx::Row;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseOrderResponse {
    pub id: Uuid,
    pub product_id: Uuid,
    pub sku: String,
    pub product_name: String,
    pub supplier: String,
    pub ordered_quantity: i32,
    pub received_quantity: i32,
    pub status: String,
    #[serde(with = "iso_utc")]
    pub created_at_utc: DateTime<Utc>,
    #[serde(with = "iso_utc")]
    pub updated_at_utc: DateTime<Utc>,
}

pub struct GetPurchaseOrdersHandler;

impl GetPurchaseOrdersHandler {
    pub async fn handle(
        pool: &PgPool,
        page: Option<i32>,
        page_size: Option<i32>,
    ) -> AppResult<PagedList<PurchaseOrderResponse>> {
        query_get_purchase_orders(pool, page, page_size).await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PurchaseOrdersQueryParams {
    page: Option<i32>,
    page_size: Option<i32>,
}

pub(crate) async fn get_purchase_orders(
    State(module): State<Arc<InventoryModule>>,
    auth: Option<Extension<AuthOutcome>>,
    Query(params): Query<PurchaseOrdersQueryParams>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|ext| &ext.0), PERM_MODIFY_INVENTORY) {
        return resp;
    }

    match GetPurchaseOrdersHandler::handle(&module.pool, params.page, params.page_size).await {
        Ok(orders) => Json(orders).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) async fn query_get_purchase_orders(
    pool: &PgPool,
    page: Option<i32>,
    page_size: Option<i32>,
) -> AppResult<PagedList<PurchaseOrderResponse>> {
    let (page, page_size, offset) = normalize_paging(page, page_size);
    let total_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM inventory.purchase_orders")
        .fetch_one(pool)
        .await
        .map_err(|e| AppError::failure("Inventory.QueryError", e.to_string()))?;
    let rows = sqlx::query(
        r#"SELECT p.id, p.product_id, s.sku, s.product_name, p.supplier, p.ordered_quantity, p.received_quantity,
                  p.status, p.created_at_utc, p.updated_at_utc
           FROM inventory.purchase_orders p
           JOIN inventory.stock_items s ON s.product_id = p.product_id
           ORDER BY p.created_at_utc DESC, p.id DESC
           LIMIT $1 OFFSET $2"#,
    )
    .bind(i64::from(page_size))
    .bind(offset)
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::failure("Inventory.QueryError", e.to_string()))?;

    let items = rows
        .iter()
        .map(|r| PurchaseOrderResponse {
            id: r.get("id"),
            product_id: r.get("product_id"),
            sku: r.get("sku"),
            product_name: r.get("product_name"),
            supplier: r.get("supplier"),
            ordered_quantity: r.get("ordered_quantity"),
            received_quantity: r.get("received_quantity"),
            status: r.get("status"),
            created_at_utc: r.get("created_at_utc"),
            updated_at_utc: r.get("updated_at_utc"),
        })
        .collect();
    Ok(PagedList::new(
        items,
        page,
        page_size,
        i32::try_from(total_count).unwrap_or(i32::MAX),
    ))
}
