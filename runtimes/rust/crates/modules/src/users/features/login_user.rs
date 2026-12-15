use crate::users::database::UsersDb;
use crate::users::domain::UserErrors;
use crate::users::features::get_user_permissions::query_get_permissions_by_identity_id;
use crate::users::UsersModule;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use modular_monolith_common::auth::issue_hs512_jwt;
use modular_monolith_common::auth::verify_password_async;
use modular_monolith_common::auth::AuthConfig;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Validator;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::null_as_empty;
use modular_monolith_common::web::ApiJson;
use serde::Deserialize;
use serde::Serialize;
use sqlx::PgPool;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct LoginUserCommand {
    pub email: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthTokenResponse {
    pub access_token: String,
    pub user_id: Uuid,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
}

pub struct LoginUserHandler;

impl LoginUserHandler {
    pub async fn handle(
        db: &UsersDb,
        pool: &PgPool,
        auth_config: &AuthConfig,
        cmd: LoginUserCommand,
    ) -> AppResult<AuthTokenResponse> {
        let mut v = Validator::new();
        v.not_empty(&cmd.email, "Email");
        v.email(&cmd.email, "Email");
        v.not_empty(&cmd.password, "Password");
        v.finish()?;

        const DUMMY_ARGON2ID_HASH: &str =
            "$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY";

        let normalized_email = cmd.email.trim().to_ascii_lowercase();
        let Some(user) = db.get_by_email(&normalized_email).await? else {
            let _ = verify_password_async(cmd.password, DUMMY_ARGON2ID_HASH.to_string()).await;
            return Err(UserErrors::invalid_credentials());
        };
        let Some(ref stored_hash) = user.password_hash else {
            let _ = verify_password_async(cmd.password, DUMMY_ARGON2ID_HASH.to_string()).await;
            return Err(UserErrors::invalid_credentials());
        };
        if stored_hash.trim().is_empty()
            || !verify_password_async(cmd.password, stored_hash.clone()).await
        {
            return Err(UserErrors::invalid_credentials());
        }
        if !user.is_active {
            return Err(UserErrors::deactivated());
        }

        let mut roles: Vec<String> = user.roles.iter().map(|r| r.as_str().to_string()).collect();
        roles.sort();

        let token = issue_hs512_jwt(auth_config, user.id, &user.identity_id, &user.email, &roles)?;

        let mut permissions = query_get_permissions_by_identity_id(pool, &user.identity_id)
            .await?
            .map(|p| p.permissions)
            .unwrap_or_default();
        permissions.sort();

        Ok(AuthTokenResponse {
            access_token: token,
            user_id: user.id,
            email: user.email,
            first_name: user.first_name,
            last_name: user.last_name,
            roles,
            permissions,
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoginUserRequest {
    #[serde(default, deserialize_with = "null_as_empty")]
    email: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    password: String,
}

pub(crate) async fn login_user(
    State(module): State<Arc<UsersModule>>,
    ApiJson(req): ApiJson<LoginUserRequest>,
) -> Response {
    if module.is_oidc_mode() {
        return api_problem(UserErrors::local_auth_disabled_login());
    }
    match LoginUserHandler::handle(
        &module.db,
        &module.pool,
        &module.auth_config,
        LoginUserCommand {
            email: req.email,
            password: req.password,
        },
    )
    .await
    {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(err) => api_problem(err),
    }
}
