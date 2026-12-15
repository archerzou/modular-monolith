use crate::inventory::domain::InventoryErrors;
use crate::inventory::features::get_stock_items::StockItemResponse;
use crate::inventory::InventoryModule;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::parse_uuid_param;
use modular_monolith_common::web::RawIdPath;
use sqlx::PgPool;
use sqlx::Row;
use std::sync::Arc;
use uuid::Uuid;

pub struct GetStockByProductHandler;

impl GetStockByProductHandler {
    pub async fn handle(pool: &PgPool, product_id: Uuid) -> AppResult<StockItemResponse> {
        query_get_stock_by_product(pool, product_id)
            .await?
            .ok_or_else(|| InventoryErrors::stock_item_not_found(product_id))
    }
}

pub(crate) async fn get_stock_by_product(
    State(module): State<Arc<InventoryModule>>,
    axum::extract::Path(raw_product_id): RawIdPath,
) -> Response {
    let product_id = match parse_uuid_param(&raw_product_id, "productId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match GetStockByProductHandler::handle(&module.pool, product_id).await {
        Ok(item) => (StatusCode::OK, Json(item)).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) async fn query_get_stock_by_product(
    pool: &PgPool,
    product_id: Uuid,
) -> AppResult<Option<StockItemResponse>> {
    let row_opt = sqlx::query(
        r#"SELECT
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
        WHERE s.product_id = $1"#,
    )
    .bind(product_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| AppError::failure("Inventory.QueryError", e.to_string()))?;

    Ok(row_opt.map(|r| map_stock_response(&r)))
}

pub(crate) fn map_stock_response(r: &sqlx::postgres::PgRow) -> StockItemResponse {
    StockItemResponse {
        id: r.get("id"),
        product_id: r.get("product_id"),
        sku: r.get("sku"),
        product_name: r.get("product_name"),
        quantity_on_hand: r.get("quantity_on_hand"),
        quantity_reserved: r.get("quantity_reserved"),
        available_quantity: r.get("available_quantity"),
        reorder_threshold: r.get("reorder_threshold"),
        is_low_stock: r.get("is_low_stock"),
        is_discontinued: r.get("is_discontinued"),
        updated_at_utc: r.get("updated_at_utc"),
    }
}
