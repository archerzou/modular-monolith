use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductPublishedDomainEvent {
    pub product_id: Uuid,
    pub sku: String,
    pub name: String,
    #[serde(serialize_with = "rust_decimal::serde::float::serialize")]
    pub unit_price: Decimal,
    pub currency: String,
}

impl ProductPublishedDomainEvent {
    pub const EVENT_TYPE: &'static str = "ProductPublishedDomainEvent";
}
