package io.modularmonolith.modules.users.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.modules.users.database.UsersDb;
import io.modularmonolith.modules.users.domain.users.Role;
import io.modularmonolith.modules.users.domain.users.User;
import io.modularmonolith.modules.users.domain.users.UserErrors;
import java.util.Locale;
import java.util.Optional;
import java.util.UUID;
import org.springframework.dao.DataIntegrityViolationException;

/** The ProvisionExternalUser use case: its request types, handler, endpoint and event handlers. */
public final class ProvisionExternalUser {
    private ProvisionExternalUser() {
    }

    public static record ProvisionExternalUserCommand(
            String identityId,
            String email,
            String firstName,
            String lastName) {
    }

    public static final class ProvisionExternalUserCommandHandler {
            private final Clock clock;
        private final UsersDb uow;

        public ProvisionExternalUserCommandHandler(Clock clock, UsersDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<UUID> handle(ProvisionExternalUserCommand cmd) {
            Optional<ValidationDomainError> err = ValidationSupport.create()
                    .notBlank("IdentityId", cmd.identityId()).maxLength("IdentityId", cmd.identityId(), 128)
                    .notBlank("Email", cmd.email())
                    .maxLength("Email", cmd.email() == null ? null : cmd.email().toLowerCase(Locale.ROOT), 256)
                    .notBlank("FirstName", cmd.firstName()).maxLength("FirstName", cmd.firstName(), 100)
                    .notBlank("LastName", cmd.lastName()).maxLength("LastName", cmd.lastName(), 100)
                    .build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }

            try {
                return provision(cmd);
            } catch (DataIntegrityViolationException e) {
                if (!UsersDb.isUniqueViolation(e, UsersDb.IDENTITY_ID_INDEX)
                        && !UsersDb.isUniqueViolation(e, UsersDb.EMAIL_INDEX)) {
                    throw e;
                }
                // A concurrent first sign-in of the same identity provisioned it first,
                // or another account took the email.
                Optional<User> provisioned = uow.getByIdentityId(cmd.identityId().trim());
                if (provisioned.isPresent()) {
                    return Result.success(provisioned.get().id());
                }
                return Result.failure(UserErrors.EMAIL_ALREADY_IN_USE);
            }
        }

        private Result<UUID> provision(ProvisionExternalUserCommand cmd) {
            return uow.inTransaction(() -> {
                Optional<User> bySub = uow.getByIdentityId(cmd.identityId().trim());
                if (bySub.isPresent()) {
                    return Result.success(bySub.get().id());
                }
                String email = cmd.email().trim().toLowerCase(Locale.ROOT);
                Optional<User> byEmail = uow.getByEmail(email);
                if (byEmail.isPresent()) {
                    return Result.failure(UserErrors.EMAIL_ALREADY_IN_USE);
                }
                Result<User> created = User.createFromExternalIdentity(
                        cmd.identityId(), email, cmd.firstName(), cmd.lastName(), Role.CUSTOMER, clock.utcNow());
                if (created.isFailure()) {
                    return Result.failure(created.error());
                }
                uow.insert(created.value());
                return Result.success(created.value().id());
            });
        }
    }
}
