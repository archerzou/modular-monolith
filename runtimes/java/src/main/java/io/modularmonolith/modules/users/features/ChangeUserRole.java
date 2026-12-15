package io.modularmonolith.modules.users.features;

import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.InMemoryCache;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.users.database.UsersDb;
import io.modularmonolith.modules.users.domain.users.Role;
import io.modularmonolith.modules.users.domain.users.User;
import io.modularmonolith.modules.users.domain.users.UserErrors;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/** The ChangeUserRole use case: its request types, handler, endpoint and event handlers. */
public final class ChangeUserRole {
    private ChangeUserRole() {
    }

    public static record ChangeUserRoleCommand(UUID userId, String roleName) {
    }

    public static final class ChangeUserRoleCommandHandler {
            private final InMemoryCache cache;
        private final UsersDb uow;

        public ChangeUserRoleCommandHandler(InMemoryCache cache, UsersDb uow) {
            this.cache = cache;
            this.uow = uow;
        }
        public Result<Void> handle(ChangeUserRoleCommand cmd) {
            Optional<ValidationDomainError> err = ValidationSupport.create()
                    .notEmptyUuid("UserId", cmd.userId())
                    .notBlank("RoleName", cmd.roleName()).maxLength("RoleName", cmd.roleName(), 50)
                    .build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }

            Role role = Role.fromName(cmd.roleName());
            if (role == null) {
                return Result.failure(UserErrors.invalidRole(cmd.roleName()));
            }

            Result<String> changed = uow.inTransaction(() -> {
                Optional<User> opt = uow.getById(cmd.userId());
                if (opt.isEmpty()) {
                    return Result.<String>failure(UserErrors.notFound(cmd.userId()));
                }
                User user = opt.get();
                user.setSingleRole(role);
                uow.update(user);
                return Result.success(user.identityId());
            });
            if (changed.isFailure()) {
                return Result.failure(changed.error());
            }
            // Evicted after the commit: before it, a concurrent request would read and re-cache the old role.
            cache.remove("auth:permissions:" + changed.value());
            return Result.success();
        }
    }

    @RestController
    public static final class ChangeUserRoleEndpoint {
        public record RolePayload(String roleName) {
        }

        private final ChangeUserRoleCommandHandler changeRoleHandler;

        public ChangeUserRoleEndpoint(ChangeUserRoleCommandHandler changeRoleHandler) {
            this.changeRoleHandler = changeRoleHandler;
        }

        @PutMapping("/api/users/{id}/role")
        @RequirePermission("users:modify")
        public ResponseEntity<Object> assignRole(@PathVariable("id") UUID id, @RequestBody RolePayload body) {
            return ApiResults.noContent(changeRoleHandler.handle(new ChangeUserRoleCommand(id, body.roleName())));
        }
    }
}
