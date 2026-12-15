use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentDispatchedDomainEvent {
    pub shipment_id: Uuid,
    pub shipment_number: String,
    pub order_id: Uuid,
    pub carrier: String,
    pub tracking_code: String,
}

impl ShipmentDispatchedDomainEvent {
    pub const EVENT_TYPE: &'static str = "ShipmentDispatchedDomainEvent";
}
