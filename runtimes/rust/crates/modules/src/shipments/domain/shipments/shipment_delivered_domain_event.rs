use chrono::{DateTime, Utc};
use modular_monolith_common::domain::iso_utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentDeliveredDomainEvent {
    pub shipment_id: Uuid,
    pub shipment_number: String,
    pub order_id: Uuid,
    #[serde(with = "iso_utc")]
    pub delivered_at_utc: DateTime<Utc>,
}

impl ShipmentDeliveredDomainEvent {
    pub const EVENT_TYPE: &'static str = "ShipmentDeliveredDomainEvent";
}
