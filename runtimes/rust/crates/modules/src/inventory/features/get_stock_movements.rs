use crate::inventory::features::permissions::PERM_READ_INVENTORY;
use crate::inventory::InventoryModule;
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
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use serde::Deserialize;
use serde::Serialize;
use sqlx::Row;
use sqlx::{AssertSqlSafe, PgPool};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StockMovementResponse {
    pub id: Uuid,
    pub product_id: Uuid,
    pub sku: String,
    pub movement_type: String,
    pub quantity_delta: i32,
    pub reference: String,
    #[serde(with = "iso_utc")]
    pub occurred_at_utc: DateTime<Utc>,
}

pub struct GetStockMovementsHandler;

impl GetStockMovementsHandler {
    pub async fn handle(
        pool: &PgPool,
        product_id: Option<Uuid>,
        limit: i32,
    ) -> AppResult<Vec<StockMovementResponse>> {
        let clamped = limit.clamp(1, 200);
        query_get_stock_movements(pool, product_id, clamped).await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MovementsQueryParams {
    product_id: Option<String>,
    limit: Option<i32>,
}

pub(crate) async fn get_stock_movements(
    State(module): State<Arc<InventoryModule>>,
    auth: Option<Extension<AuthOutcome>>,
    Query(params): Query<MovementsQueryParams>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_READ_INVENTORY) {
        return resp;
    }
    let product_id = match params
        .product_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match Uuid::parse_str(raw) {
            Ok(id) => Some(id),
            Err(_) => {
                return api_problem(AppError::single_validation(
                    "ProductId.Invalid",
                    "Invalid productId UUID parameter.",
                ))
            }
        },
        None => None,
    };

    match GetStockMovementsHandler::handle(&module.pool, product_id, params.limit.unwrap_or(50))
        .await
    {
        Ok(list) => (StatusCode::OK, Json(list)).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) async fn query_get_stock_movements(
    pool: &PgPool,
    product_id: Option<Uuid>,
    limit: i32,
) -> AppResult<Vec<StockMovementResponse>> {
    let filters: &[&str] = if product_id.is_some() {
        &["m.product_id = $1"]
    } else {
        &[]
    };
    let filter = where_clause(filters);
    let sql = format!(
        r#"SELECT
            m.id,
            m.product_id,
            m.sku,
            m.movement_type,
            m.quantity_delta,
            m.reference,
            m.occurred_at_utc
        FROM inventory.stock_movements m
        {filter}
        ORDER BY m.occurred_at_utc DESC, m.sku ASC, m.movement_type ASC
        LIMIT $2"#
    );
    let rows = sqlx::query(AssertSqlSafe(sql))
        .bind(product_id)
        .bind(limit as i64)
        .fetch_all(pool)
        .await
        .map_err(|e| AppError::failure("Inventory.QueryError", e.to_string()))?;

    Ok(rows
        .into_iter()
        .map(|r| StockMovementResponse {
            id: r.get("id"),
            product_id: r.get("product_id"),
            sku: r.get("sku"),
            movement_type: r.get("movement_type"),
            quantity_delta: r.get("quantity_delta"),
            reference: r.get("reference"),
            occurred_at_utc: r.get("occurred_at_utc"),
        })
        .collect())
}
