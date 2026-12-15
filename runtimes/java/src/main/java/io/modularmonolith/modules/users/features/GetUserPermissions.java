package io.modularmonolith.modules.users.features;

import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.domain.DomainError;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.modules.users.database.UsersDb;

/** The GetUserPermissions use case: its request types, handler, endpoint and event handlers. */
public final class GetUserPermissions {
    private GetUserPermissions() {
    }

    public static record GetUserPermissionsQuery(String identityId) {
    }

    public static final class GetUserPermissionsQueryHandler {
        private final UsersDb readQueries;

        public GetUserPermissionsQueryHandler(UsersDb readQueries) {
            this.readQueries = readQueries;
        }
        public Result<IPermissionService.PermissionsResponse> handle(GetUserPermissionsQuery query) {
            return readQueries.findActivePermissions(query.identityId())
                    .map(Result::success)
                    .orElseGet(() -> Result.failure(DomainError.notFound(
                            "Users.PermissionsNotFound",
                            "No active permissions found for identity '" + query.identityId() + "'.")));
        }
    }
}
