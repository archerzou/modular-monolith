package io.modularmonolith.modules.users.domain.users;

import io.modularmonolith.common.domain.DomainError;
import java.util.UUID;

public final class UserErrors {
    public static final DomainError EMAIL_ALREADY_IN_USE =
            DomainError.conflict("Users.EmailAlreadyInUse", "The specified email address is already registered.");

    public static final DomainError INVALID_CREDENTIALS =
            DomainError.problem("Users.InvalidCredentials", "Invalid email or password.");

    public static final DomainError DEACTIVATED =
            DomainError.problem("Users.Deactivated", "This user account has been deactivated.");

    public static final DomainError LOCAL_AUTH_DISABLED_REGISTER = DomainError.problem(
            "Users.LocalAuthDisabled",
            "Local password registration is disabled when Authentication:Mode is set to 'Oidc'. Authenticate via your configured Identity Provider.");

    public static final DomainError LOCAL_AUTH_DISABLED_LOGIN = DomainError.problem(
            "Users.LocalAuthDisabled",
            "Local password login is disabled when Authentication:Mode is set to 'Oidc'. Obtain a bearer token from your configured Identity Provider.");

    private UserErrors() {
    }

    public static DomainError notFound(UUID userId) {
        return DomainError.notFound("Users.NotFound", "The user with identifier '" + userId + "' was not found.");
    }

    public static DomainError invalidRole(String roleName) {
        return DomainError.problem("Users.InvalidRole", "The role '" + roleName + "' is not recognized.");
    }
}
