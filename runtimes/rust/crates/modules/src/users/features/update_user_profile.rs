use crate::users::contracts::UserProfileUpdatedIntegrationEvent;
use crate::users::database::UsersDb;
use crate::users::domain::permissions;
use crate::users::domain::UserErrors;
use crate::users::domain::UserProfileUpdatedDomainEvent;
use crate::users::UsersModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use chrono::DateTime;
use chrono::Utc;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::event_bus::publish_integration_event;
use modular_monolith_common::event_bus::EventBus;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::kernel::Validator;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::null_as_empty;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::ApiJson;
use modular_monolith_common::web::AuthOutcome;
use serde::Deserialize;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct UpdateUserProfileCommand {
    pub user_id: Uuid,
    pub first_name: String,
    pub last_name: String,
}

pub struct UpdateUserProfileHandler;

impl UpdateUserProfileHandler {
    pub async fn handle(
        db: &UsersDb,
        clock: &Clock,
        cmd: UpdateUserProfileCommand,
    ) -> AppResult<()> {
        let mut v = Validator::new();
        v.not_nil_uuid(cmd.user_id, "UserId");
        v.not_empty(&cmd.first_name, "FirstName");
        v.max_len(&cmd.first_name, 100, "FirstName");
        v.not_empty(&cmd.last_name, "LastName");
        v.max_len(&cmd.last_name, 100, "LastName");
        v.finish()?;

        db.in_tx(async {
            let Some(mut user) = db.get_by_id_for_update(cmd.user_id).await? else {
                return Err(UserErrors::not_found(cmd.user_id));
            };
            // Read under the row lock, so two updates of one user are stamped in commit order:
            // the Orders customer projection keeps the profile with the newest timestamp.
            user.update_profile(&cmd.first_name, &cmd.last_name, clock.utc_now())?;
            let events = user.take_domain_events();
            db.update(&user, &events).await
        })
        .await
    }
}

pub struct UserProfileUpdatedDomainEventHandler;

impl UserProfileUpdatedDomainEventHandler {
    pub async fn handle(
        event_bus: &dyn EventBus,
        event_id: Uuid,
        occurred_on_utc: DateTime<Utc>,
        ev: UserProfileUpdatedDomainEvent,
    ) -> AppResult<()> {
        publish_integration_event(
            event_bus,
            &UserProfileUpdatedIntegrationEvent {
                id: event_id,
                occurred_on_utc,
                user_id: ev.user_id,
                email: ev.email,
                first_name: ev.first_name,
                last_name: ev.last_name,
            },
        )
        .await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateProfileRequest {
    #[serde(default, deserialize_with = "null_as_empty")]
    first_name: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    last_name: String,
}

pub(crate) async fn update_profile(
    State(module): State<Arc<UsersModule>>,
    auth: Option<Extension<AuthOutcome>>,
    ApiJson(req): ApiJson<UpdateProfileRequest>,
) -> Response {
    let principal = match require_permission(auth.as_ref().map(|e| &e.0), permissions::GET_USER) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    match UpdateUserProfileHandler::handle(
        &module.db,
        &module.clock,
        UpdateUserProfileCommand {
            user_id: principal.user_id,
            first_name: req.first_name,
            last_name: req.last_name,
        },
    )
    .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => api_problem(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use modular_monolith_common::event_bus::RawIntegrationEvent;
    use std::sync::Mutex;

    #[derive(Default)]
    struct RecordingBus {
        published: Mutex<Vec<RawIntegrationEvent>>,
    }

    #[async_trait]
    impl EventBus for RecordingBus {
        fn transport_name(&self) -> &'static str {
            "recording"
        }

        async fn publish_raw(&self, event: RawIntegrationEvent) -> AppResult<()> {
            self.published.lock().unwrap().push(event);
            Ok(())
        }

        async fn start(&self) -> AppResult<()> {
            Ok(())
        }

        async fn stop(&self) {}

        async fn pending_count(&self, _subscription_name: &str) -> usize {
            0
        }
    }

    #[tokio::test]
    async fn profile_updated_integration_event_carries_the_email() {
        let bus = RecordingBus::default();
        let (event_id, user_id, occurred_on_utc) = (Uuid::now_v7(), Uuid::now_v7(), Utc::now());

        UserProfileUpdatedDomainEventHandler::handle(
            &bus,
            event_id,
            occurred_on_utc,
            UserProfileUpdatedDomainEvent {
                user_id,
                email: "liam@example.com".into(),
                first_name: "Liam".into(),
                last_name: "Vance".into(),
            },
        )
        .await
        .expect("published");

        let published = bus.published.lock().unwrap();
        assert_eq!(published.len(), 1);
        assert_eq!(published[0].topic_name, "user-profile-updated");
        assert_eq!(published[0].occurred_on_utc, occurred_on_utc);
        let payload = &published[0].payload;
        assert_eq!(payload["userId"], user_id.to_string());
        assert_eq!(payload["email"], "liam@example.com");
        assert_eq!(payload["firstName"], "Liam");
        assert_eq!(payload["lastName"], "Vance");
    }
}
