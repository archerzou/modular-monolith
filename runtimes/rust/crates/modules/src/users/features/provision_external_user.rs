use crate::users::database::UsersDb;
use crate::users::domain::Role;
use crate::users::domain::User;
use crate::users::domain::UserErrors;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::ErrorType;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::kernel::Validator;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct ProvisionExternalUserCommand {
    pub identity_id: String,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
}

pub struct ProvisionExternalUserHandler;

impl ProvisionExternalUserHandler {
    pub async fn handle(
        db: &UsersDb,
        clock: &Clock,
        cmd: ProvisionExternalUserCommand,
    ) -> AppResult<Uuid> {
        let mut v = Validator::new();
        v.not_empty(&cmd.identity_id, "IdentityId");
        v.max_len(&cmd.identity_id, 128, "IdentityId");
        v.not_empty(&cmd.email, "Email");
        v.max_len(&cmd.email, 256, "Email");
        v.not_empty(&cmd.first_name, "FirstName");
        v.max_len(&cmd.first_name, 100, "FirstName");
        v.not_empty(&cmd.last_name, "LastName");
        v.max_len(&cmd.last_name, 100, "LastName");
        v.finish()?;

        if let Some(existing) = db.get_by_identity_id(cmd.identity_id.trim()).await? {
            return Ok(existing.id);
        }

        let normalized_email = cmd.email.trim().to_ascii_lowercase();
        if db.get_by_email(&normalized_email).await?.is_some() {
            return Err(UserErrors::email_already_in_use());
        }

        let mut created = User::create_from_external_identity(
            &cmd.identity_id,
            &normalized_email,
            &cmd.first_name,
            &cmd.last_name,
            Role::Customer,
            clock.utc_now(),
        )?;
        let events = created.take_domain_events();
        match db.insert(&created, &events).await {
            Ok(()) => Ok(created.id),
            // A concurrent first sign-in of the same identity inserted the user first.
            Err(err) if err.error_type == ErrorType::Conflict => db
                .get_by_identity_id(cmd.identity_id.trim())
                .await?
                .map(|existing| existing.id)
                .ok_or(err),
            Err(err) => Err(err),
        }
    }
}
