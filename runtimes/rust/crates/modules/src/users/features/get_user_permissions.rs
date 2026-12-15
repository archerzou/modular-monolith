use modular_monolith_common::auth::PermissionsResponse;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use sqlx::PgPool;
use sqlx::Row;
use uuid::Uuid;

pub struct GetUserPermissionsHandler;

impl GetUserPermissionsHandler {
    pub async fn handle(pool: &PgPool, identity_id: &str) -> AppResult<PermissionsResponse> {
        query_get_permissions_by_identity_id(pool, identity_id)
            .await?
            .ok_or_else(|| {
                AppError::not_found(
                    "Users.IdentityNotFound",
                    format!("Active user with identity '{identity_id}' was not found."),
                )
            })
    }
}

pub(crate) async fn query_get_permissions_by_identity_id(
    pool: &PgPool,
    identity_id: &str,
) -> AppResult<Option<PermissionsResponse>> {
    let rows = sqlx::query(
        r#"SELECT DISTINCT
            u.id AS user_id,
            rp.permission_code AS permission
        FROM users.users u
        JOIN users.user_roles ur ON ur.user_id = u.id
        JOIN users.role_permissions rp ON rp.role_name = ur.role_name
        WHERE u.identity_id = $1 AND u.is_active = TRUE"#,
    )
    .bind(identity_id)
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::failure("Users.PermissionsQueryError", e.to_string()))?;

    if rows.is_empty() {
        return Ok(None);
    }

    let user_id: Uuid = rows[0].get("user_id");
    let mut permissions: Vec<String> = rows
        .into_iter()
        .map(|r| r.get::<String, _>("permission"))
        .collect();
    permissions.sort();
    permissions.dedup();
    Ok(Some(PermissionsResponse {
        user_id,
        permissions,
    }))
}
