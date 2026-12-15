use chrono::{DateTime, Utc};
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::DomainEventEnvelope;
use uuid::Uuid;

use super::{Role, UserProfileUpdatedDomainEvent, UserRegisteredDomainEvent};

#[derive(Debug, Clone)]
pub struct User {
    pub id: Uuid,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub password_hash: Option<String>,
    pub identity_id: String,
    pub is_active: bool,
    pub created_at_utc: DateTime<Utc>,
    pub roles: Vec<Role>,
    domain_events: Vec<DomainEventEnvelope>,
}

impl User {
    pub fn create(
        email: &str,
        first_name: &str,
        last_name: &str,
        password_hash: String,
        initial_role: Role,
        created_at_utc: DateTime<Utc>,
    ) -> AppResult<Self> {
        if email.trim().is_empty() {
            return Err(AppError::problem(
                "Users.InvalidEmail",
                "Email is required.",
            ));
        }
        let id = Uuid::now_v7();
        let mut user = Self {
            id,
            email: email.trim().to_ascii_lowercase(),
            first_name: first_name.trim().to_string(),
            last_name: last_name.trim().to_string(),
            password_hash: Some(password_hash),
            identity_id: id.to_string(),
            is_active: true,
            created_at_utc,
            roles: vec![initial_role],
            domain_events: Vec::new(),
        };
        user.domain_events.push(DomainEventEnvelope::new(
            UserRegisteredDomainEvent::EVENT_TYPE,
            created_at_utc,
            &UserRegisteredDomainEvent { user_id: id },
        ));
        Ok(user)
    }

    pub fn create_from_external_identity(
        identity_id: &str,
        email: &str,
        first_name: &str,
        last_name: &str,
        initial_role: Role,
        created_at_utc: DateTime<Utc>,
    ) -> AppResult<Self> {
        if identity_id.trim().is_empty() {
            return Err(AppError::problem(
                "Users.InvalidIdentityId",
                "External identity subject is required.",
            ));
        }
        if email.trim().is_empty() {
            return Err(AppError::problem(
                "Users.InvalidEmail",
                "Email is required.",
            ));
        }
        let id = Uuid::now_v7();
        let mut user = Self {
            id,
            email: email.trim().to_ascii_lowercase(),
            first_name: first_name.trim().to_string(),
            last_name: last_name.trim().to_string(),
            password_hash: None,
            identity_id: identity_id.trim().to_string(),
            is_active: true,
            created_at_utc,
            roles: vec![initial_role],
            domain_events: Vec::new(),
        };
        user.domain_events.push(DomainEventEnvelope::new(
            UserRegisteredDomainEvent::EVENT_TYPE,
            created_at_utc,
            &UserRegisteredDomainEvent { user_id: id },
        ));
        Ok(user)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn rehydrate(
        id: Uuid,
        email: String,
        first_name: String,
        last_name: String,
        password_hash: Option<String>,
        identity_id: String,
        is_active: bool,
        created_at_utc: DateTime<Utc>,
        roles: Vec<Role>,
    ) -> Self {
        Self {
            id,
            email,
            first_name,
            last_name,
            password_hash,
            identity_id,
            is_active,
            created_at_utc,
            roles,
            domain_events: Vec::new(),
        }
    }

    pub fn link_external_identity(&mut self, identity_id: &str) {
        if !identity_id.trim().is_empty() {
            self.identity_id = identity_id.trim().to_string();
        }
    }

    pub fn update_profile(
        &mut self,
        first_name: &str,
        last_name: &str,
        occurred_on_utc: DateTime<Utc>,
    ) -> AppResult<()> {
        let trimmed_first = first_name.trim();
        let trimmed_last = last_name.trim();
        if self.first_name == trimmed_first && self.last_name == trimmed_last {
            return Ok(());
        }
        self.first_name = trimmed_first.to_string();
        self.last_name = trimmed_last.to_string();
        self.domain_events.push(DomainEventEnvelope::new(
            UserProfileUpdatedDomainEvent::EVENT_TYPE,
            occurred_on_utc,
            &UserProfileUpdatedDomainEvent {
                user_id: self.id,
                email: self.email.clone(),
                first_name: self.first_name.clone(),
                last_name: self.last_name.clone(),
            },
        ));
        Ok(())
    }

    pub fn set_single_role(&mut self, role: Role) {
        self.roles.clear();
        self.roles.push(role);
    }

    pub fn take_domain_events(&mut self) -> Vec<DomainEventEnvelope> {
        std::mem::take(&mut self.domain_events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::users::domain::UserErrors;

    #[test]
    fn user_creation_normalizes_email_and_emits_registered_event() {
        let now = Utc::now();
        let mut user = User::create(
            "  Admin@Example.COM ",
            " Elena ",
            " Vance ",
            "HASH-SALT".into(),
            Role::Admin,
            now,
        )
        .expect("created");
        assert_eq!(user.email, "admin@example.com");
        assert_eq!(user.first_name, "Elena");
        assert_eq!(user.take_domain_events().len(), 1);
    }

    #[test]
    fn profile_update_is_idempotent_when_unchanged() {
        let now = Utc::now();
        let mut user = User::create(
            "a@b.io",
            "Liam",
            "O'Connor",
            "H".into(),
            Role::Customer,
            now,
        )
        .expect("created");
        let _ = user.take_domain_events();

        user.update_profile("Liam", "O'Connor", now).expect("noop");
        assert!(user.take_domain_events().is_empty());

        user.update_profile("Liam", "Vance", now).expect("changed");
        let events = user.take_domain_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].content["email"], "a@b.io");
        assert_eq!(events[0].content["lastName"], "Vance");
        assert_eq!(events[0].occurred_on_utc, now);
    }

    #[test]
    fn roles_external_identity_and_user_errors_cover_all_branches() {
        let now = Utc::now();
        for (role, name) in [
            (Role::Admin, "Admin"),
            (Role::CatalogManager, "CatalogManager"),
            (Role::WarehouseOperator, "WarehouseOperator"),
            (Role::Customer, "Customer"),
        ] {
            assert_eq!(role.as_str(), name);
            assert_eq!(Role::from_name(name), Some(role));
        }
        assert_eq!(Role::from_name("UnknownRole"), None);

        assert!(User::create("  ", "A", "B", "H".into(), Role::Customer, now).is_err());
        assert!(
            User::create_from_external_identity(" ", "a@b.io", "A", "B", Role::Customer, now)
                .is_err()
        );
        assert!(
            User::create_from_external_identity("sub-1", " ", "A", "B", Role::Customer, now)
                .is_err()
        );

        let mut ext = User::create_from_external_identity(
            " auth0|123 ",
            " Ext@Example.com ",
            " Ada ",
            " Lovelace ",
            Role::Customer,
            now,
        )
        .expect("external user created");
        assert_eq!(ext.identity_id, "auth0|123");
        assert_eq!(ext.email, "ext@example.com");
        assert!(ext.password_hash.is_none());
        assert_eq!(ext.take_domain_events().len(), 1);

        ext.link_external_identity("   ");
        assert_eq!(ext.identity_id, "auth0|123");
        ext.link_external_identity(" okta|456 ");
        assert_eq!(ext.identity_id, "okta|456");

        ext.set_single_role(Role::WarehouseOperator);
        assert_eq!(ext.roles, vec![Role::WarehouseOperator]);

        let rehydrated = User::rehydrate(
            ext.id,
            ext.email.clone(),
            ext.first_name.clone(),
            ext.last_name.clone(),
            None,
            ext.identity_id.clone(),
            false,
            now,
            vec![Role::Customer],
        );
        assert!(!rehydrated.is_active);

        let _ = UserErrors::not_found(Uuid::now_v7());
        let _ = UserErrors::email_already_in_use();
        let _ = UserErrors::invalid_credentials();
        let _ = UserErrors::deactivated();
        let _ = UserErrors::invalid_role("Bogus");
        let _ = UserErrors::local_auth_disabled_register();
        let _ = UserErrors::local_auth_disabled_login();
    }
}
