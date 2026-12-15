package io.modularmonolith.common.auth;

import jakarta.servlet.http.HttpServletRequest;

public final class AppAuthContext {
    public static final String ATTR_USER = "io.modularmonolith.authenticatedUser";

    private AppAuthContext() {
    }

    public static IPermissionService.AuthenticatedUser currentUser(HttpServletRequest request) {
        Object attr = request.getAttribute(ATTR_USER);
        if (attr instanceof IPermissionService.AuthenticatedUser user) {
            return user;
        }
        return null;
    }
}
