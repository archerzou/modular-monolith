use chrono::{DateTime, Utc};
use modular_monolith_common::domain::iso_utc;
use modular_monolith_common::event_bus::IntegrationEvent;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::orders::contracts::OrderLineItemContract;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderPlacedIntegrationEvent {
    pub id: Uuid,
    #[serde(with = "iso_utc")]
    pub occurred_on_utc: DateTime<Utc>,
    pub order_id: Uuid,
    pub order_number: String,
    pub customer_id: Uuid,
    pub customer_name: String,
    pub recipient_name: Option<String>,
    pub customer_email: String,
    pub shipping_street: String,
    pub shipping_city: String,
    pub shipping_country: String,
    pub shipping_postal_code: String,
    pub items: Vec<OrderLineItemContract>,
}

impl IntegrationEvent for OrderPlacedIntegrationEvent {
    const EVENT_TYPE_NAME: &'static str = "OrderPlacedIntegrationEvent";

    fn event_id(&self) -> Uuid {
        self.id
    }

    fn occurred_on_utc(&self) -> DateTime<Utc> {
        self.occurred_on_utc
    }
}
