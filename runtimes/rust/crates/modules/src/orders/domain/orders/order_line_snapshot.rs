use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderLineSnapshot {
    pub product_id: Uuid,
    pub sku: String,
    pub product_name: String,
    pub quantity: i32,
    #[serde(serialize_with = "rust_decimal::serde::float::serialize")]
    pub unit_price: Decimal,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_decimal_strings_and_json_numbers_decode_to_the_same_price() {
        let mut item = serde_json::json!({
            "productId": Uuid::now_v7(), "sku": "PRICE", "productName": "Fixture",
            "quantity": 1, "unitPrice": "19.9500"
        });
        let legacy: OrderLineSnapshot = serde_json::from_value(item.clone()).unwrap();
        item["unitPrice"] = serde_json::json!(19.95);
        let current: OrderLineSnapshot = serde_json::from_value(item).unwrap();
        assert_eq!(legacy.unit_price, current.unit_price);
        assert!(serde_json::to_value(current).unwrap()["unitPrice"].is_number());
    }
}
