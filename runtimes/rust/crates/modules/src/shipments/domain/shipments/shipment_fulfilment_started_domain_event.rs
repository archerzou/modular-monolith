use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Raised when the warehouse first moves a shipment out of `Pending`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentFulfilmentStartedDomainEvent {
    pub shipment_id: Uuid,
    pub shipment_number: String,
    pub order_id: Uuid,
}

impl ShipmentFulfilmentStartedDomainEvent {
    pub const EVENT_TYPE: &'static str = "ShipmentFulfilmentStartedDomainEvent";
}
