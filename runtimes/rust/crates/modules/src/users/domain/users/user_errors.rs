use modular_monolith_common::domain::AppError;
use uuid::Uuid;

pub struct UserErrors;

impl UserErrors {
    pub fn not_found(user_id: Uuid) -> AppError {
        AppError::not_found(
            "Users.NotFound",
            format!("The user with identifier '{user_id}' was not found."),
        )
    }

    pub fn email_already_in_use() -> AppError {
        AppError::conflict(
            "Users.EmailAlreadyInUse",
            "The specified email address is already registered.",
        )
    }

    pub fn invalid_credentials() -> AppError {
        AppError::problem("Users.InvalidCredentials", "Invalid email or password.")
    }

    pub fn deactivated() -> AppError {
        AppError::problem(
            "Users.Deactivated",
            "This user account has been deactivated.",
        )
    }

    pub fn invalid_role(role_name: &str) -> AppError {
        AppError::problem(
            "Users.InvalidRole",
            format!("The role '{role_name}' is not recognized."),
        )
    }

    pub fn local_auth_disabled_register() -> AppError {
        AppError::problem(
            "Users.LocalAuthDisabled",
            "Local password registration is disabled when Authentication:Mode is set to 'Oidc'. Authenticate via your configured Identity Provider.",
        )
    }

    pub fn local_auth_disabled_login() -> AppError {
        AppError::problem(
            "Users.LocalAuthDisabled",
            "Local password login is disabled when Authentication:Mode is set to 'Oidc'. Obtain a bearer token from your configured Identity Provider.",
        )
    }
}
