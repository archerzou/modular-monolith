package io.modularmonolith.common;

import io.modularmonolith.common.domain.DomainError;
import io.modularmonolith.common.domain.ErrorType;
import io.modularmonolith.common.domain.ValidationDomainError;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;

public final class ValidationSupport {
    private static final Pattern EMAIL_PATTERN = Pattern.compile("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$");

    private final List<DomainError> errors = new ArrayList<>();
    private final Set<String> failedFields = new HashSet<>();

    private ValidationSupport() {
    }

    public static ValidationSupport create() {
        return new ValidationSupport();
    }

    public ValidationSupport notBlank(String field, String value) {
        if (value == null || value.isBlank()) {
            addError(field + ".NotEmpty", "'" + field + "' must not be empty.");
        }
        return this;
    }

    public ValidationSupport notNull(String field, Object value) {
        if (value == null) {
            addError(field + ".NotEmpty", "'" + field + "' must not be empty.");
        }
        return this;
    }

    public ValidationSupport notEmptyUuid(String field, UUID value) {
        if (value == null || value.equals(new UUID(0L, 0L))) {
            addError(field + ".NotEmpty", "'" + field + "' must not be empty.");
        }
        return this;
    }

    public ValidationSupport notEmptyCollection(String field, Collection<?> collection) {
        if (collection == null || collection.isEmpty()) {
            addError(field + ".NotEmpty", "'" + field + "' must not be empty.");
        }
        return this;
    }

    public ValidationSupport maxLength(String field, String value, int max) {
        return value == null ? this : checkLength(field, value.length(), max);
    }

    public ValidationSupport maxCodePoints(String field, String value, int max) {
        return value == null ? this : checkLength(field, value.codePointCount(0, value.length()), max);
    }

    private ValidationSupport checkLength(String field, int length, int max) {
        if (length > max) {
            addError(field + ".MaxLength", "The length of '" + field + "' must be " + max + " characters or fewer.");
        }
        return this;
    }

    public ValidationSupport minLength(String field, String value, int min) {
        if (value != null && value.length() < min) {
            addError(field + ".MinLength", "The length of '" + field + "' must be at least " + min + " characters.");
        }
        return this;
    }

    public ValidationSupport exactLength(String field, String value, int length) {
        if (value != null && value.length() != length) {
            addError(field + ".Length", "'" + field + "' must be " + length + " characters in length.");
        }
        return this;
    }

    public ValidationSupport email(String field, String value) {
        if (value != null && !value.isBlank() && !EMAIL_PATTERN.matcher(value.trim()).matches()) {
            addError(field + ".InvalidFormat", "'" + field + "' is not a valid email address.");
        }
        return this;
    }

    public ValidationSupport matches(String field, String value, Pattern pattern, String message) {
        if (value != null && !value.isBlank() && !pattern.matcher(value.trim()).matches()) {
            addError(field + ".InvalidFormat", message);
        }
        return this;
    }

    public ValidationSupport greaterThanZero(String field, int value) {
        if (value <= 0) {
            addError(field + ".GreaterThan", "'" + field + "' must be greater than '0'.");
        }
        return this;
    }

    public ValidationSupport greaterThanZero(String field, BigDecimal value) {
        if (value == null || value.compareTo(BigDecimal.ZERO) <= 0) {
            addError(field + ".GreaterThan", "'" + field + "' must be greater than '0'.");
        }
        return this;
    }

    public ValidationSupport nonNegative(String field, int value) {
        if (value < 0) {
            addError(field + ".GreaterThanOrEqual", "'" + field + "' must be greater than or equal to '0'.");
        }
        return this;
    }

    public ValidationSupport maxValue(String field, int value, int max) {
        if (value > max) {
            addError(field + ".LessThanOrEqual", "'" + field + "' must be less than or equal to '" + max + "'.");
        }
        return this;
    }

    public ValidationSupport between(String field, int value, int min, int max) {
        if (value < min || value > max) {
            addError(field + ".OutOfRange", "'" + field + "' must be between " + min + " and " + max + ".");
        }
        return this;
    }

    /**
     * Records {@code <Field>.<Rule>} unless the field already failed: each field reports only its first failing
     * rule, so check rules in the order NotEmpty, length, format, numeric (conformance spec 5.1).
     */
    public ValidationSupport addError(String code, String description) {
        String field = code.substring(0, Math.max(code.lastIndexOf('.'), 0));
        if (failedFields.add(field)) {
            errors.add(new DomainError(code, description, ErrorType.VALIDATION));
        }
        return this;
    }

    public Optional<ValidationDomainError> build() {
        return errors.isEmpty()
                ? Optional.empty()
                : Optional.of(new ValidationDomainError(errors));
    }
}
