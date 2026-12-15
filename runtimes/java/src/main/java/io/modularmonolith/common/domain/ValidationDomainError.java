package io.modularmonolith.common.domain;

import java.util.List;

public final class ValidationDomainError extends DomainError {
    private final List<DomainError> errors;

    public ValidationDomainError(List<DomainError> errors) {
        super("General.Validation", "One or more validation errors occurred.", ErrorType.VALIDATION);
        this.errors = List.copyOf(errors);
    }

    public List<DomainError> errors() {
        return errors;
    }
}
