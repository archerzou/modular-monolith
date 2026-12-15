use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct StockReservationLine {
    pub id: Uuid,
    pub stock_reservation_id: Uuid,
    pub product_id: Uuid,
    pub sku: String,
    pub product_name: String,
    pub quantity: i32,
}
