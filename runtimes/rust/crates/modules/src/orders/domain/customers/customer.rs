use chrono::{DateTime, Utc};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct Customer {
    pub id: Uuid,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub created_at_utc: DateTime<Utc>,
}

impl Customer {
    pub fn create(
        id: Uuid,
        email: &str,
        first_name: &str,
        last_name: &str,
        created_at_utc: DateTime<Utc>,
    ) -> Self {
        Self {
            id,
            email: email.trim().to_ascii_lowercase(),
            first_name: first_name.trim().to_string(),
            last_name: last_name.trim().to_string(),
            created_at_utc,
        }
    }

    pub fn full_name(&self) -> String {
        format!("{} {}", self.first_name, self.last_name)
            .trim()
            .to_string()
    }

    pub fn update_name(&mut self, first_name: &str, last_name: &str) {
        self.first_name = first_name.trim().to_string();
        self.last_name = last_name.trim().to_string();
    }
}
