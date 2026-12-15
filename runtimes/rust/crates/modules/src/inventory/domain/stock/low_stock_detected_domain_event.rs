use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LowStockDetectedDomainEvent {
    pub product_id: Uuid,
    pub sku: String,
    pub product_name: String,
    pub available_quantity: i32,
    pub reorder_threshold: i32,
}

impl LowStockDetectedDomainEvent {
    pub const EVENT_TYPE: &'static str = "LowStockDetectedDomainEvent";
}
