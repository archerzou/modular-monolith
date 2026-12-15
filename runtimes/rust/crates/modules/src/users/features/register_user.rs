use crate::users::contracts::UserRegisteredIntegrationEvent;
use crate::users::database::UsersDb;
use crate::users::domain::Role;
use crate::users::domain::User;
use crate::users::domain::UserErrors;
use crate::users::domain::UserRegisteredDomainEvent;
use crate::users::features::get_user::GetUserHandler;
use crate::users::UsersModule;
use axum::extract::State;
use axum::http::header;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use chrono::DateTime;
use chrono::Utc;
use modular_monolith_common::auth::hash_password_async;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::event_bus::publish_integration_event;
use modular_monolith_common::event_bus::EventBus;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::kernel::Validator;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::null_as_empty;
use modular_monolith_common::web::ApiJson;
use serde::Deserialize;
use sqlx::PgPool;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct RegisterUserCommand {
    pub email: String,
    pub password: String,
    pub first_name: String,
    pub last_name: String,
}

pub struct RegisterUserHandler;

impl RegisterUserHandler {
    /// Public self-registration: every account starts as a `Customer`.
    pub async fn handle(db: &UsersDb, clock: &Clock, cmd: RegisterUserCommand) -> AppResult<Uuid> {
        Self::handle_with_role(db, clock, cmd, Role::Customer).await
    }

    /// Registers an account with a given role. Only the development seeder calls this; it is not
    /// reachable over HTTP.
    pub(crate) async fn handle_with_role(
        db: &UsersDb,
        clock: &Clock,
        cmd: RegisterUserCommand,
        target_role: Role,
    ) -> AppResult<Uuid> {
        let mut v = Validator::new();
        v.not_empty(&cmd.email, "Email");
        v.email(&cmd.email, "Email");
        v.max_len(&cmd.email, 256, "Email");
        v.not_empty(&cmd.password, "Password");
        v.min_len(&cmd.password, 8, "Password");
        v.max_len(&cmd.password, 128, "Password");
        v.not_empty(&cmd.first_name, "FirstName");
        v.max_len(&cmd.first_name, 100, "FirstName");
        v.not_empty(&cmd.last_name, "LastName");
        v.max_len(&cmd.last_name, 100, "LastName");
        v.finish()?;

        let normalized_email = cmd.email.trim().to_ascii_lowercase();
        if db.exists_by_email(&normalized_email).await? {
            return Err(UserErrors::email_already_in_use());
        }

        let password_hash = hash_password_async(cmd.password).await;
        let mut user = User::create(
            &normalized_email,
            &cmd.first_name,
            &cmd.last_name,
            password_hash,
            target_role,
            clock.utc_now(),
        )?;
        let events = user.take_domain_events();
        db.insert(&user, &events).await?;
        Ok(user.id)
    }
}

pub struct UserRegisteredDomainEventHandler;

impl UserRegisteredDomainEventHandler {
    pub async fn handle(
        pool: &PgPool,
        event_bus: &dyn EventBus,
        event_id: Uuid,
        occurred_on_utc: DateTime<Utc>,
        ev: UserRegisteredDomainEvent,
    ) -> AppResult<()> {
        let user = GetUserHandler::handle(pool, ev.user_id).await?;
        publish_integration_event(
            event_bus,
            &UserRegisteredIntegrationEvent {
                id: event_id,
                occurred_on_utc,
                user_id: user.id,
                email: user.email,
                first_name: user.first_name,
                last_name: user.last_name,
            },
        )
        .await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegisterUserRequest {
    #[serde(default, deserialize_with = "null_as_empty")]
    email: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    password: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    first_name: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    last_name: String,
}

pub(crate) async fn register_user(
    State(module): State<Arc<UsersModule>>,
    ApiJson(req): ApiJson<RegisterUserRequest>,
) -> Response {
    if module.is_oidc_mode() {
        return api_problem(UserErrors::local_auth_disabled_register());
    }
    match RegisterUserHandler::handle(
        &module.db,
        &module.clock,
        RegisterUserCommand {
            email: req.email,
            password: req.password,
            first_name: req.first_name,
            last_name: req.last_name,
        },
    )
    .await
    {
        Ok(id) => (
            StatusCode::CREATED,
            [(header::LOCATION, format!("/api/users/{id}"))],
            Json(serde_json::json!({ "userId": id })),
        )
            .into_response(),
        Err(err) => api_problem(err),
    }
}
