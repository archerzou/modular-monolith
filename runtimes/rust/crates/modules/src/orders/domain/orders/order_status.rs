use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum OrderStatus {
    PendingStock,
    Confirmed,
    Shipped,
    Delivered,
    StockRejected,
    Cancelled,
}

impl OrderStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::PendingStock => "PendingStock",
            Self::Confirmed => "Confirmed",
            Self::Shipped => "Shipped",
            Self::Delivered => "Delivered",
            Self::StockRejected => "StockRejected",
            Self::Cancelled => "Cancelled",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "Confirmed" => Self::Confirmed,
            "Shipped" => Self::Shipped,
            "Delivered" => Self::Delivered,
            "StockRejected" => Self::StockRejected,
            "Cancelled" => Self::Cancelled,
            _ => Self::PendingStock,
        }
    }
}
