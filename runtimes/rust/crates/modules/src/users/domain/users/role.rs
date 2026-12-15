use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Role {
    Admin,
    CatalogManager,
    WarehouseOperator,
    Customer,
}

impl Role {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Admin => "Admin",
            Self::CatalogManager => "CatalogManager",
            Self::WarehouseOperator => "WarehouseOperator",
            Self::Customer => "Customer",
        }
    }

    pub fn from_name(raw: &str) -> Option<Self> {
        match raw {
            "Admin" => Some(Self::Admin),
            "CatalogManager" => Some(Self::CatalogManager),
            "WarehouseOperator" => Some(Self::WarehouseOperator),
            "Customer" => Some(Self::Customer),
            _ => None,
        }
    }
}
