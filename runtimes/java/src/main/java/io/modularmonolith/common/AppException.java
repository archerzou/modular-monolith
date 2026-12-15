package io.modularmonolith.common;

import io.modularmonolith.common.domain.DomainError;

public final class AppException extends RuntimeException {
    private final String requestName;
    private final DomainError error;

    public AppException(String requestName, DomainError error) {
        super("Application operation '" + requestName + "' failed with error " + error);
        this.requestName = requestName;
        this.error = error;
    }

    public String requestName() {
        return requestName;
    }

    public DomainError error() {
        return error;
    }
}
