use chrono::{DateTime, Utc};
use uuid::Uuid;

use super::StockMovementType;

#[derive(Debug, Clone)]
pub struct StockMovement {
    pub id: Uuid,
    pub stock_item_id: Uuid,
    pub product_id: Uuid,
    pub sku: String,
    pub movement_type: StockMovementType,
    pub quantity_delta: i32,
    pub reference: String,
    pub occurred_at_utc: DateTime<Utc>,
}

impl StockMovement {
    pub fn create(
        stock_item_id: Uuid,
        product_id: Uuid,
        sku: &str,
        movement_type: StockMovementType,
        quantity_delta: i32,
        reference: String,
        occurred_at_utc: DateTime<Utc>,
    ) -> Self {
        Self {
            id: Uuid::now_v7(),
            stock_item_id,
            product_id,
            sku: sku.to_string(),
            movement_type,
            quantity_delta,
            reference,
            occurred_at_utc,
        }
    }
}
