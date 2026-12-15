use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserRegisteredDomainEvent {
    pub user_id: Uuid,
}

impl UserRegisteredDomainEvent {
    pub const EVENT_TYPE: &'static str = "UserRegisteredDomainEvent";
}
