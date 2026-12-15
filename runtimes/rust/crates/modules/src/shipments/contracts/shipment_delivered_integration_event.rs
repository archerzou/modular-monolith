use chrono::{DateTime, Utc};
use modular_monolith_common::domain::iso_utc;
use modular_monolith_common::event_bus::IntegrationEvent;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentDeliveredIntegrationEvent {
    pub id: Uuid,
    #[serde(with = "iso_utc")]
    pub occurred_on_utc: DateTime<Utc>,
    pub shipment_id: Uuid,
    pub shipment_number: String,
    pub order_id: Uuid,
    #[serde(with = "iso_utc")]
    pub delivered_at_utc: DateTime<Utc>,
}

impl IntegrationEvent for ShipmentDeliveredIntegrationEvent {
    const EVENT_TYPE_NAME: &'static str = "ShipmentDeliveredIntegrationEvent";

    fn event_id(&self) -> Uuid {
        self.id
    }

    fn occurred_on_utc(&self) -> DateTime<Utc> {
        self.occurred_on_utc
    }
}
