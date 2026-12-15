use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProductStatus {
    Draft,
    Active,
    Discontinued,
}

impl ProductStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Draft => "Draft",
            Self::Active => "Active",
            Self::Discontinued => "Discontinued",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "Active" => Self::Active,
            "Discontinued" => Self::Discontinued,
            _ => Self::Draft,
        }
    }
}
