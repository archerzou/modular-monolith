use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductPriceUpdatedDomainEvent {
    pub product_id: Uuid,
    pub sku: String,
    #[serde(serialize_with = "rust_decimal::serde::float::serialize")]
    pub previous_unit_price: Decimal,
    #[serde(serialize_with = "rust_decimal::serde::float::serialize")]
    pub new_unit_price: Decimal,
    pub currency: String,
}

impl ProductPriceUpdatedDomainEvent {
    pub const EVENT_TYPE: &'static str = "ProductPriceUpdatedDomainEvent";
}
