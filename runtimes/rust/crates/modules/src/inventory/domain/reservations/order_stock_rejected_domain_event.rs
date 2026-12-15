use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderStockRejectedDomainEvent {
    pub order_id: Uuid,
    pub order_number: String,
    pub reason: String,
}

impl OrderStockRejectedDomainEvent {
    pub const EVENT_TYPE: &'static str = "OrderStockRejectedDomainEvent";
}
