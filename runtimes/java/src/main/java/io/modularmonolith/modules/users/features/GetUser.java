package io.modularmonolith.modules.users.features;

import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.users.database.UserRow;
import io.modularmonolith.modules.users.database.UsersDb;
import io.modularmonolith.modules.users.domain.users.UserErrors;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/** The GetUser use case: its request types, handler, endpoint and event handlers. */
public final class GetUser {
    private GetUser() {
    }

    public static record GetUserQuery(UUID userId) {
    }

    public static final class GetUserQueryHandler {
        private final UsersDb readQueries;

        public GetUserQueryHandler(UsersDb readQueries) {
            this.readQueries = readQueries;
        }
        public Result<UserResponse> handle(GetUserQuery query) {
            return readQueries.findUserById(query.userId())
                    .map(row -> Result.success(UserResponse.fromRow(row)))
                    .orElseGet(() -> Result.failure(UserErrors.notFound(query.userId())));
        }
    }

    public static record UserResponse(
            UUID id,
            String email,
            String firstName,
            String lastName,
            boolean isActive,
            Instant createdAtUtc,
            List<String> roles) {

        public static UserResponse fromRow(UserRow row) {
            return new UserResponse(
                    row.id(), row.email(), row.firstName(), row.lastName(), row.isActive(), row.createdAtUtc(), row.roles());
        }
    }

    @RestController
    public static final class GetCurrentUserEndpoint {
        private final GetUserQueryHandler getUserHandler;

        public GetCurrentUserEndpoint(GetUserQueryHandler getUserHandler) {
            this.getUserHandler = getUserHandler;
        }

        @GetMapping("/api/users/me")
        @RequirePermission("users:read")
        public ResponseEntity<Object> currentProfile(HttpServletRequest req) {
            IPermissionService.AuthenticatedUser caller = AppAuthContext.currentUser(req);
            if (caller == null) {
                return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
            }
            return ApiResults.ok(getUserHandler.handle(new GetUserQuery(caller.userId())));
        }
    }
}
