use crate::users::domain::permissions;
use crate::users::domain::UserErrors;
use crate::users::UsersModule;
use axum::extract::Extension;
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
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use serde::Deserialize;
use serde::Serialize;
use sqlx::PgPool;
use sqlx::Row;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserResponse {
    pub id: Uuid,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub is_active: bool,
    #[serde(with = "iso_utc")]
    pub created_at_utc: DateTime<Utc>,
    pub roles: Vec<String>,
}

pub struct GetUserHandler;

impl GetUserHandler {
    pub async fn handle(pool: &PgPool, user_id: Uuid) -> AppResult<UserResponse> {
        query_get_user_by_id(pool, user_id)
            .await?
            .ok_or_else(|| UserErrors::not_found(user_id))
    }
}

pub(crate) async fn get_current_user(
    State(module): State<Arc<UsersModule>>,
    auth: Option<Extension<AuthOutcome>>,
) -> Response {
    let principal = match require_permission(auth.as_ref().map(|e| &e.0), permissions::GET_USER) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    match GetUserHandler::handle(&module.pool, principal.user_id).await {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(err) => api_problem(err),
    }
}

pub(crate) async fn query_get_user_by_id(
    pool: &PgPool,
    user_id: Uuid,
) -> AppResult<Option<UserResponse>> {
    let rows = sqlx::query(
        r#"SELECT
            u.id,
            u.email,
            u.first_name,
            u.last_name,
            u.is_active,
            u.created_at_utc,
            ur.role_name
        FROM users.users u
        LEFT JOIN users.user_roles ur ON ur.user_id = u.id
        WHERE u.id = $1"#,
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::failure("Users.QueryError", e.to_string()))?;

    if rows.is_empty() {
        return Ok(None);
    }

    let first = &rows[0];
    let mut roles: Vec<String> = rows
        .iter()
        .filter_map(|r| r.get::<Option<String>, _>("role_name"))
        .filter(|s| !s.trim().is_empty())
        .collect();
    roles.sort();
    roles.dedup();

    Ok(Some(UserResponse {
        id: first.get("id"),
        email: first.get("email"),
        first_name: first.get("first_name"),
        last_name: first.get("last_name"),
        is_active: first.get("is_active"),
        created_at_utc: first.get("created_at_utc"),
        roles,
    }))
}
