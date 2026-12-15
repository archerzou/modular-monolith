use chrono::{DateTime, Utc};
use modular_monolith_common::domain::iso_utc;
use modular_monolith_common::event_bus::IntegrationEvent;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProfileUpdatedIntegrationEvent {
    pub id: Uuid,
    #[serde(with = "iso_utc")]
    pub occurred_on_utc: DateTime<Utc>,
    pub user_id: Uuid,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
}

impl IntegrationEvent for UserProfileUpdatedIntegrationEvent {
    const EVENT_TYPE_NAME: &'static str = "UserProfileUpdatedIntegrationEvent";

    fn event_id(&self) -> Uuid {
        self.id
    }

    fn occurred_on_utc(&self) -> DateTime<Utc> {
        self.occurred_on_utc
    }
}
