use crate::orders::features::get_order_by_id::map_order_response;
use crate::orders::features::get_order_by_id::OrderResponse;
use crate::orders::features::get_order_by_id::{order_items_from_row, order_items_lateral};
use crate::orders::features::permissions::PERM_MANAGE_ORDERS;
use crate::orders::features::permissions::PERM_READ_ORDERS;
use crate::orders::OrdersModule;
use axum::extract::Extension;
use axum::extract::Query;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use modular_monolith_common::database::where_clause;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::normalize_paging;
use modular_monolith_common::kernel::PagedList;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use serde::Deserialize;
use sqlx::Row;
use sqlx::{AssertSqlSafe, PgPool};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct GetOrdersQuery {
    pub customer_id: Option<Uuid>,
    pub status: Option<String>,
    pub page: i32,
    pub page_size: i32,
}

pub struct GetOrdersHandler;

impl GetOrdersHandler {
    pub async fn handle(
        pool: &PgPool,
        query: GetOrdersQuery,
    ) -> AppResult<PagedList<OrderResponse>> {
        let (page, page_size, offset) = normalize_paging(Some(query.page), Some(query.page_size));
        let status = query
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        query_get_orders(pool, query.customer_id, status, page, page_size, offset).await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GetOrdersParams {
    mine_only: Option<bool>,
    status: Option<String>,
    page: Option<i32>,
    page_size: Option<i32>,
}

pub(crate) async fn get_orders(
    State(module): State<Arc<OrdersModule>>,
    auth: Option<Extension<AuthOutcome>>,
    Query(params): Query<GetOrdersParams>,
) -> Response {
    let principal = match require_permission(auth.as_ref().map(|e| &e.0), PERM_READ_ORDERS) {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    let can_manage_all = principal.has_permission(PERM_MANAGE_ORDERS);
    let filter_customer_id = if params.mine_only == Some(true) || !can_manage_all {
        Some(principal.user_id)
    } else {
        None
    };

    match GetOrdersHandler::handle(
        &module.pool,
        GetOrdersQuery {
            customer_id: filter_customer_id,
            status: params.status,
            page: params.page.unwrap_or(1),
            page_size: params.page_size.unwrap_or(25),
        },
    )
    .await
    {
        Ok(paged) => (StatusCode::OK, Json(paged)).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) async fn query_get_orders(
    pool: &PgPool,
    customer_id: Option<Uuid>,
    status: Option<&str>,
    page: i32,
    page_size: i32,
    offset: i64,
) -> AppResult<PagedList<OrderResponse>> {
    let mut filters = Vec::new();
    if customer_id.is_some() {
        filters.push("o.customer_id = $1");
    }
    if status.is_some() {
        filters.push("o.status = $2");
    }
    // The count, the page and each order's lines in one statement: one round trip, one snapshot.
    // A page past the end still returns the single count row, with NULL order columns.
    let sql = format!(
        concat!(
            r#"SELECT t.total_count, p.*, i.*
        FROM (
            SELECT COUNT(*)::int AS total_count
            FROM orders.orders o
            {filter}
        ) t
        LEFT JOIN (
            SELECT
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
                o.updated_at_utc
            FROM orders.orders o
            {filter}
            ORDER BY o.created_at_utc DESC
            LIMIT $3 OFFSET $4
        ) p ON true
        "#,
            order_items_lateral!("p.id"),
            r#"
        ORDER BY p.created_at_utc DESC"#
        ),
        filter = where_clause(&filters)
    );
    let rows = sqlx::query(AssertSqlSafe(sql))
        .bind(customer_id)
        .bind(status)
        .bind(page_size as i64)
        .bind(offset)
        .fetch_all(pool)
        .await
        .map_err(|e| AppError::failure("Orders.QueryError", e.to_string()))?;

    let total_count: i32 = rows.first().map_or(0, |r| r.get("total_count"));
    let responses = rows
        .iter()
        .filter(|r| r.get::<Option<Uuid>, _>("id").is_some())
        .map(|r| map_order_response(r, order_items_from_row(r)))
        .collect();

    Ok(PagedList::new(responses, page, page_size, total_count))
}
