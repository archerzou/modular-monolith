use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductDiscontinuedDomainEvent {
    pub product_id: Uuid,
    pub sku: String,
}

impl ProductDiscontinuedDomainEvent {
    pub const EVENT_TYPE: &'static str = "ProductDiscontinuedDomainEvent";
}
