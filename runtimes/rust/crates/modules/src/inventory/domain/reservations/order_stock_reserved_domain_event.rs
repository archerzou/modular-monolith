use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::ReservedLineSnapshot;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderStockReservedDomainEvent {
    pub order_id: Uuid,
    pub customer_id: Option<Uuid>,
    pub order_number: String,
    pub recipient_name: String,
    pub shipping_street: String,
    pub shipping_city: String,
    pub shipping_country: String,
    pub shipping_postal_code: String,
    pub reserved_items: Vec<ReservedLineSnapshot>,
}

impl OrderStockReservedDomainEvent {
    pub const EVENT_TYPE: &'static str = "OrderStockReservedDomainEvent";
}
