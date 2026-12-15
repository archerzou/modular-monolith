package io.modularmonolith.common.domain;

import java.util.Objects;
import java.util.function.Function;
import java.util.function.Supplier;

public final class Result<T> {
    private final boolean success;
    private final T value;
    private final DomainError error;

    private Result(boolean success, T value, DomainError error) {
        if (success && error != DomainError.NONE) {
            throw new IllegalArgumentException("Successful result must have DomainError.NONE.");
        }
        if (!success && error == DomainError.NONE) {
            throw new IllegalArgumentException("Failed result must carry a non-empty DomainError.");
        }
        this.success = success;
        this.value = value;
        this.error = Objects.requireNonNull(error, "error");
    }

    public static Result<Void> success() {
        return new Result<>(true, null, DomainError.NONE);
    }

    public static <T> Result<T> success(T value) {
        return new Result<>(true, value, DomainError.NONE);
    }

    public static <T> Result<T> failure(DomainError error) {
        return new Result<>(false, null, error);
    }

    public boolean isSuccess() {
        return success;
    }

    public boolean isFailure() {
        return !success;
    }

    public T value() {
        if (!success) {
            throw new IllegalStateException("Cannot access value of a failed Result: " + error);
        }
        return value;
    }

    public DomainError error() {
        return error;
    }

    public <R> R match(Function<T, R> onSuccess, Function<Result<T>, R> onFailure) {
        return success ? onSuccess.apply(value) : onFailure.apply(this);
    }

    public <R> R matchVoid(Supplier<R> onSuccess, Function<Result<T>, R> onFailure) {
        return success ? onSuccess.get() : onFailure.apply(this);
    }
}
