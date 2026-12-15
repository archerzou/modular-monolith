package io.modularmonolith.common.auth;

import io.modularmonolith.common.domain.Result;
import java.util.Set;
import java.util.UUID;

public interface IPermissionService {
    record ExternalIdentityInfo(String identityId, String email, String firstName, String lastName) {
    }

    record PermissionsResponse(UUID userId, Set<String> permissions) {
    }

    record AuthenticatedUser(
            UUID userId,
            String identityId,
            String email,
            Set<String> roles,
            Set<String> permissions) {
    }

    Result<PermissionsResponse> getUserPermissions(String identityId);

    Result<PermissionsResponse> getOrProvisionExternalUser(ExternalIdentityInfo externalIdentity);
}
