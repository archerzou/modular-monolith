use crate::inventory::features::get_stock_by_product::map_stock_response;
use crate::inventory::InventoryModule;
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
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::{normalize_paging, PagedList};
use modular_monolith_common::web::api_problem;
use serde::Deserialize;
use serde::Serialize;
use sqlx::{AssertSqlSafe, PgPool, Row};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StockItemResponse {
    pub id: Uuid,
    pub product_id: Uuid,
    pub sku: String,
    pub product_name: String,
    pub quantity_on_hand: i32,
    pub quantity_reserved: i32,
    pub available_quantity: i32,
    pub reorder_threshold: i32,
    pub is_low_stock: bool,
    pub is_discontinued: bool,
    #[serde(with = "iso_utc")]
    pub updated_at_utc: DateTime<Utc>,
}

pub struct GetStockItemsHandler;

impl GetStockItemsHandler {
    pub async fn handle(
        pool: &PgPool,
        low_stock_only: bool,
        page: Option<i32>,
        page_size: Option<i32>,
    ) -> AppResult<PagedList<StockItemResponse>> {
        query_get_stock_items(pool, low_stock_only, page, page_size).await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StockQueryParams {
    low_stock_only: Option<bool>,
    page: Option<i32>,
    page_size: Option<i32>,
}

pub(crate) async fn get_stock_items(
    State(module): State<Arc<InventoryModule>>,
    Query(params): Query<StockQueryParams>,
) -> Response {
    match GetStockItemsHandler::handle(
        &module.pool,
        params.low_stock_only.unwrap_or(false),
        params.page,
        params.page_size,
    )
    .await
    {
        Ok(items) => (StatusCode::OK, Json(items)).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) async fn query_get_stock_items(
    pool: &PgPool,
    low_stock_only: bool,
    page: Option<i32>,
    page_size: Option<i32>,
) -> AppResult<PagedList<StockItemResponse>> {
    let (page, page_size, offset) = normalize_paging(page, page_size);
    let filters: &[&str] = if low_stock_only {
        &["(s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued"]
    } else {
        &[]
    };
    let filter = where_clause(filters);
    // The count and the page in one statement: one round trip, one snapshot. A page past the end
    // still returns the single count row, with NULL stock columns.
    let sql = format!(
        r#"SELECT t.total_count, p.*
        FROM (
            SELECT COUNT(*)::int AS total_count
            FROM inventory.stock_items s
            {filter}
        ) t
        LEFT JOIN (
            SELECT
                s.id,
                s.product_id,
                s.sku,
                s.product_name,
                s.quantity_on_hand,
                s.quantity_reserved,
                (s.quantity_on_hand - s.quantity_reserved) AS available_quantity,
                s.reorder_threshold,
                ((s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued) AS is_low_stock,
                s.is_discontinued,
                s.updated_at_utc
            FROM inventory.stock_items s
            {filter}
            ORDER BY s.sku ASC
            LIMIT $1 OFFSET $2
        ) p ON true
        ORDER BY p.sku ASC"#
    );
    let rows = sqlx::query(AssertSqlSafe(sql))
        .bind(i64::from(page_size))
        .bind(offset)
        .fetch_all(pool)
        .await
        .map_err(|e| AppError::failure("Inventory.QueryError", e.to_string()))?;

    let total_count: i32 = rows.first().map_or(0, |r| r.get("total_count"));
    Ok(PagedList::new(
        rows.iter()
            .filter(|r| r.get::<Option<uuid::Uuid>, _>("id").is_some())
            .map(map_stock_response)
            .collect(),
        page,
        page_size,
        total_count,
    ))
}
