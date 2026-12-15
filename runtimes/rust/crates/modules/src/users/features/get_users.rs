use crate::users::domain::permissions;
use crate::users::features::get_user::UserResponse;
use crate::users::UsersModule;
use axum::extract::Extension;
use axum::extract::Query;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::{normalize_paging, PagedList};
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use serde::Deserialize;
use sqlx::PgPool;
use sqlx::Row;
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;

pub struct GetUsersHandler;

impl GetUsersHandler {
    pub async fn handle(
        pool: &PgPool,
        page: Option<i32>,
        page_size: Option<i32>,
    ) -> AppResult<PagedList<UserResponse>> {
        query_get_users(pool, page, page_size).await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsersQueryParams {
    page: Option<i32>,
    page_size: Option<i32>,
}

pub(crate) async fn get_users(
    State(module): State<Arc<UsersModule>>,
    auth: Option<Extension<AuthOutcome>>,
    Query(params): Query<UsersQueryParams>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), permissions::MODIFY_USER) {
        return resp;
    }
    match GetUsersHandler::handle(&module.pool, params.page, params.page_size).await {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) async fn query_get_users(
    pool: &PgPool,
    page: Option<i32>,
    page_size: Option<i32>,
) -> AppResult<PagedList<UserResponse>> {
    let (page, page_size, offset) = normalize_paging(page, page_size);
    let total_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users.users")
        .fetch_one(pool)
        .await
        .map_err(|e| AppError::failure("Users.QueryError", e.to_string()))?;
    let rows = sqlx::query(
        r#"SELECT
            u.id,
            u.email,
            u.first_name,
            u.last_name,
            u.is_active,
            u.created_at_utc,
            ur.role_name
        FROM (
            SELECT id, email, first_name, last_name, is_active, created_at_utc
            FROM users.users
            ORDER BY created_at_utc DESC, id DESC
            LIMIT $1 OFFSET $2
        ) u
        LEFT JOIN users.user_roles ur ON ur.user_id = u.id
        ORDER BY u.created_at_utc DESC, u.id DESC"#,
    )
    .bind(i64::from(page_size))
    .bind(offset)
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::failure("Users.QueryError", e.to_string()))?;

    let mut ordered_ids: Vec<Uuid> = Vec::new();
    let mut map: HashMap<Uuid, UserResponse> = HashMap::new();

    for row in rows {
        let id: Uuid = row.get("id");
        let role_opt: Option<String> = row.get("role_name");
        let entry = map.entry(id).or_insert_with(|| {
            ordered_ids.push(id);
            UserResponse {
                id,
                email: row.get("email"),
                first_name: row.get("first_name"),
                last_name: row.get("last_name"),
                is_active: row.get("is_active"),
                created_at_utc: row.get("created_at_utc"),
                roles: Vec::new(),
            }
        });
        if let Some(role) = role_opt {
            if !role.trim().is_empty() && !entry.roles.contains(&role) {
                entry.roles.push(role);
            }
        }
    }

    let mut out = Vec::with_capacity(ordered_ids.len());
    for id in ordered_ids {
        if let Some(mut u) = map.remove(&id) {
            u.roles.sort();
            out.push(u);
        }
    }
    Ok(PagedList::new(
        out,
        page,
        page_size,
        i32::try_from(total_count).unwrap_or(i32::MAX),
    ))
}
