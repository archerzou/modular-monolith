use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StockMovementType {
    InitialStock,
    Restock,
    Adjustment,
    Reserved,
    Released,
    Dispatched,
}

impl StockMovementType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::InitialStock => "InitialStock",
            Self::Restock => "Restock",
            Self::Adjustment => "Adjustment",
            Self::Reserved => "Reserved",
            Self::Released => "Released",
            Self::Dispatched => "Dispatched",
        }
    }
}
