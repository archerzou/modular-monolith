use crate::catalog::CatalogModule;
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
use serde::Deserialize;
use serde::Serialize;
use sqlx::PgPool;
use sqlx::Row;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryResponse {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub product_count: i32,
    #[serde(with = "iso_utc")]
    pub created_at_utc: DateTime<Utc>,
}

pub struct GetCategoriesHandler;

impl GetCategoriesHandler {
    pub async fn handle(pool: &PgPool) -> AppResult<Vec<CategoryResponse>> {
        query_get_categories(pool).await
    }
}

pub(crate) async fn get_categories(State(module): State<Arc<CatalogModule>>) -> Response {
    match GetCategoriesHandler::handle(&module.pool).await {
        Ok(list) => (StatusCode::OK, Json(list)).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) async fn query_get_categories(pool: &PgPool) -> AppResult<Vec<CategoryResponse>> {
    let rows = sqlx::query(
        r#"SELECT
            c.id,
            c.slug,
            c.name,
            c.description,
            COUNT(p.id)::int AS product_count,
            c.created_at_utc
        FROM catalog.categories c
        LEFT JOIN catalog.products p ON p.category_id = c.id
        GROUP BY c.id, c.slug, c.name, c.description, c.created_at_utc
        ORDER BY c.name ASC"#,
    )
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::failure("Catalog.QueryError", e.to_string()))?;

    Ok(rows
        .into_iter()
        .map(|r| CategoryResponse {
            id: r.get("id"),
            slug: r.get("slug"),
            name: r.get("name"),
            description: r.get("description"),
            product_count: r.get("product_count"),
            created_at_utc: r.get("created_at_utc"),
        })
        .collect())
}
