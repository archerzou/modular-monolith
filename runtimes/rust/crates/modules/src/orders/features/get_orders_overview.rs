use crate::orders::features::permissions::PERM_MANAGE_ORDERS;
use crate::orders::features::permissions::PERM_READ_ORDERS;
use crate::orders::OrdersModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use modular_monolith_common::database::where_clause;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde::Serialize;
use sqlx::Row;
use sqlx::{AssertSqlSafe, PgPool};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrdersOverviewResponse {
    pub total_orders: i32,
    pub pending_stock_count: i32,
    pub confirmed_count: i32,
    pub shipped_count: i32,
    pub delivered_count: i32,
    pub rejected_or_cancelled_count: i32,
    #[serde(with = "rust_decimal::serde::float")]
    pub confirmed_revenue: Decimal,
}

pub struct GetOrdersOverviewHandler;

impl GetOrdersOverviewHandler {
    pub async fn handle(
        pool: &PgPool,
        customer_id: Option<Uuid>,
    ) -> AppResult<OrdersOverviewResponse> {
        query_get_overview(pool, customer_id).await
    }
}

pub(crate) async fn get_orders_overview(
    State(module): State<Arc<OrdersModule>>,
    auth: Option<Extension<AuthOutcome>>,
) -> Response {
    let principal = match require_permission(auth.as_ref().map(|e| &e.0), PERM_READ_ORDERS) {
        Ok(principal) => principal,
        Err(resp) => return resp,
    };
    let owner = (!principal.has_permission(PERM_MANAGE_ORDERS)).then_some(principal.user_id);
    match GetOrdersOverviewHandler::handle(&module.pool, owner).await {
        Ok(overview) => (StatusCode::OK, Json(overview)).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) async fn query_get_overview(
    pool: &PgPool,
    customer_id: Option<Uuid>,
) -> AppResult<OrdersOverviewResponse> {
    let filters: &[&str] = if customer_id.is_some() {
        &["customer_id = $1"]
    } else {
        &[]
    };
    let filter = where_clause(filters);
    let sql = format!(
        r#"SELECT
            COUNT(*)::int AS total_orders,
            COUNT(*) FILTER (WHERE status = 'PendingStock')::int AS pending_stock_count,
            COUNT(*) FILTER (WHERE status = 'Confirmed')::int AS confirmed_count,
            COUNT(*) FILTER (WHERE status = 'Shipped')::int AS shipped_count,
            COUNT(*) FILTER (WHERE status = 'Delivered')::int AS delivered_count,
            COUNT(*) FILTER (WHERE status IN ('StockRejected', 'Cancelled'))::int AS rejected_or_cancelled_count,
            COALESCE(SUM(total_amount) FILTER (WHERE status IN ('Confirmed', 'Shipped', 'Delivered')), 0::numeric) AS confirmed_revenue
        FROM orders.orders {filter}"#
    );
    let row = sqlx::query(AssertSqlSafe(sql))
        .bind(customer_id)
        .fetch_one(pool)
        .await
        .map_err(|e| AppError::failure("Orders.OverviewQueryError", e.to_string()))?;

    Ok(OrdersOverviewResponse {
        total_orders: row.get("total_orders"),
        pending_stock_count: row.get("pending_stock_count"),
        confirmed_count: row.get("confirmed_count"),
        shipped_count: row.get("shipped_count"),
        delivered_count: row.get("delivered_count"),
        rejected_or_cancelled_count: row.get("rejected_or_cancelled_count"),
        confirmed_revenue: row.get("confirmed_revenue"),
    })
}
