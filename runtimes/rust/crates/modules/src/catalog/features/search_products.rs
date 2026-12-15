use crate::catalog::features::get_product_by_id::map_product_row;
use crate::catalog::features::get_product_by_id::ProductResponse;
use crate::catalog::CatalogModule;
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
use serde::Deserialize;
use sqlx::{AssertSqlSafe, PgPool, Row};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct SearchProductsQuery {
    pub search_term: Option<String>,
    pub category_id: Option<Uuid>,
    pub status: Option<String>,
    pub page: i32,
    pub page_size: i32,
}

pub struct SearchProductsHandler;

impl SearchProductsHandler {
    pub async fn handle(
        pool: &PgPool,
        query: SearchProductsQuery,
    ) -> AppResult<PagedList<ProductResponse>> {
        let (page, page_size, offset) = normalize_paging(Some(query.page), Some(query.page_size));
        let search = query
            .search_term
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let status = query
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        query_search_products(
            pool,
            search,
            query.category_id,
            status,
            page,
            page_size,
            offset,
        )
        .await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchProductsParams {
    search: Option<String>,
    category_id: Option<String>,
    status: Option<String>,
    page: Option<i32>,
    page_size: Option<i32>,
}

pub(crate) async fn search_products(
    State(module): State<Arc<CatalogModule>>,
    Query(params): Query<SearchProductsParams>,
) -> Response {
    let category_id = match params
        .category_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match Uuid::parse_str(raw) {
            Ok(id) => Some(id),
            Err(_) => {
                return api_problem(AppError::single_validation(
                    "CategoryId.Invalid",
                    "Invalid categoryId UUID parameter.",
                ))
            }
        },
        None => None,
    };

    match SearchProductsHandler::handle(
        &module.pool,
        SearchProductsQuery {
            search_term: params.search,
            category_id,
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

pub(crate) async fn query_search_products(
    pool: &PgPool,
    search_term: Option<&str>,
    category_id: Option<Uuid>,
    status: Option<&str>,
    page: i32,
    page_size: i32,
    offset: i64,
) -> AppResult<PagedList<ProductResponse>> {
    let pattern = search_term.map(|s| format!("%{s}%"));

    let mut filters = Vec::new();
    if category_id.is_some() {
        filters.push("p.category_id = $1");
    }
    if status.is_some() {
        filters.push("p.status = $2");
    }
    if pattern.is_some() {
        filters.push("(p.name ILIKE $3 OR p.sku ILIKE $3)");
    }
    let filter = where_clause(&filters);

    // The count and the page in one statement: one round trip, one snapshot. A page past the end
    // still returns the single count row, with NULL product columns.
    let sql = format!(
        r#"SELECT t.total_count, p.*
        FROM (
            SELECT COUNT(*)::int AS total_count
            FROM catalog.products p
            {filter}
        ) t
        LEFT JOIN (
            SELECT
                p.id,
                p.category_id,
                c.name AS category_name,
                p.sku,
                p.name,
                p.description,
                p.unit_price,
                p.currency,
                p.weight_grams,
                p.status,
                p.created_at_utc,
                p.updated_at_utc
            FROM catalog.products p
            JOIN catalog.categories c ON c.id = p.category_id
            {filter}
            ORDER BY p.created_at_utc DESC
            LIMIT $4 OFFSET $5
        ) p ON true
        ORDER BY p.created_at_utc DESC"#
    );
    // The best plan for a text search depends on the term (the trigram indexes for a selective one, a
    // scan for a broad one), so a search is planned for its term instead of reusing a cached plan.
    let rows = sqlx::query(AssertSqlSafe(sql))
        .persistent(pattern.is_none())
        .bind(category_id)
        .bind(status)
        .bind(pattern.as_deref())
        .bind(page_size as i64)
        .bind(offset)
        .fetch_all(pool)
        .await
        .map_err(|e| AppError::failure("Catalog.QueryError", e.to_string()))?;

    let total_count: i32 = rows.first().map_or(0, |r| r.get("total_count"));
    let items = rows
        .iter()
        .filter(|r| r.get::<Option<Uuid>, _>("id").is_some())
        .map(map_product_row)
        .collect();
    Ok(PagedList::new(items, page, page_size, total_count))
}
