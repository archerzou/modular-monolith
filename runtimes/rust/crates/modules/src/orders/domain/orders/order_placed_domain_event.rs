use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::OrderLineSnapshot;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderPlacedDomainEvent {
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
    pub items: Vec<OrderLineSnapshot>,
}

impl OrderPlacedDomainEvent {
    pub const EVENT_TYPE: &'static str = "OrderPlacedDomainEvent";
}
