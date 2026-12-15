use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProfileUpdatedDomainEvent {
    pub user_id: Uuid,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
}

impl UserProfileUpdatedDomainEvent {
    pub const EVENT_TYPE: &'static str = "UserProfileUpdatedDomainEvent";
}
