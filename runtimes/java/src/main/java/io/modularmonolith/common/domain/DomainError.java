package io.modularmonolith.common.domain;

import java.util.Objects;

public sealed class DomainError permits ValidationDomainError {
    public static final DomainError NONE = new DomainError("", "", ErrorType.FAILURE);
    public static final DomainError NULL_VALUE = new DomainError(
            "General.Null",
            "Null value was provided.",
            ErrorType.FAILURE);

    private final String code;
    private final String description;
    private final ErrorType type;

    public DomainError(String code, String description, ErrorType type) {
        this.code = Objects.requireNonNull(code, "code");
        this.description = Objects.requireNonNull(description, "description");
        this.type = Objects.requireNonNull(type, "type");
    }

    public String code() {
        return code;
    }

    public String description() {
        return description;
    }

    public ErrorType type() {
        return type;
    }

    public static DomainError failure(String code, String description) {
        return new DomainError(code, description, ErrorType.FAILURE);
    }

    public static DomainError notFound(String code, String description) {
        return new DomainError(code, description, ErrorType.NOT_FOUND);
    }

    public static DomainError problem(String code, String description) {
        return new DomainError(code, description, ErrorType.PROBLEM);
    }

    public static DomainError conflict(String code, String description) {
        return new DomainError(code, description, ErrorType.CONFLICT);
    }

    @Override
    public boolean equals(Object o) {
        if (this == o) {
            return true;
        }
        if (!(o instanceof DomainError that)) {
            return false;
        }
        return code.equals(that.code) && description.equals(that.description) && type == that.type;
    }

    @Override
    public int hashCode() {
        return Objects.hash(code, description, type);
    }

    @Override
    public String toString() {
        return code + ": " + description;
    }
}
