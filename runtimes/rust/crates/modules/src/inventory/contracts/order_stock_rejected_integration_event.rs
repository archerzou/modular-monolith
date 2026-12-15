use chrono::{DateTime, Utc};
use modular_monolith_common::domain::iso_utc;
use modular_monolith_common::event_bus::IntegrationEvent;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderStockRejectedIntegrationEvent {
    pub id: Uuid,
    #[serde(with = "iso_utc")]
    pub occurred_on_utc: DateTime<Utc>,
    pub order_id: Uuid,
    pub order_number: String,
    pub reason: String,
}

impl IntegrationEvent for OrderStockRejectedIntegrationEvent {
    const EVENT_TYPE_NAME: &'static str = "OrderStockRejectedIntegrationEvent";

    fn event_id(&self) -> Uuid {
        self.id
    }

    fn occurred_on_utc(&self) -> DateTime<Utc> {
        self.occurred_on_utc
    }
}
