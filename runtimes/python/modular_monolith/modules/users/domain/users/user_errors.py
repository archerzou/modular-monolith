from __future__ import annotations

from uuid import UUID

from modular_monolith.common.domain import Error


class UserErrors:
    EMAIL_ALREADY_IN_USE = Error.conflict(
        "Users.EmailAlreadyInUse",
        "The specified email address is already registered.",
    )
    INVALID_CREDENTIALS = Error.problem(
        "Users.InvalidCredentials",
        "Invalid email or password.",
    )
    DEACTIVATED = Error.problem(
        "Users.Deactivated",
        "This user account has been deactivated.",
    )
    LOCAL_AUTH_DISABLED_REGISTER = Error.problem(
        "Users.LocalAuthDisabled",
        "Local password registration is disabled when Authentication:Mode is set to 'Oidc'. "
        "Authenticate via your configured Identity Provider.",
    )
    LOCAL_AUTH_DISABLED_LOGIN = Error.problem(
        "Users.LocalAuthDisabled",
        "Local password login is disabled when Authentication:Mode is set to 'Oidc'. "
        "Obtain a bearer token from your configured Identity Provider.",
    )

    @staticmethod
    def not_found(user_id: UUID) -> Error:
        return Error.not_found("Users.NotFound", f"The user with identifier '{user_id}' was not found.")

    @staticmethod
    def invalid_role(role_name: str) -> Error:
        return Error.problem("Users.InvalidRole", f"The role '{role_name}' is not recognized.")
