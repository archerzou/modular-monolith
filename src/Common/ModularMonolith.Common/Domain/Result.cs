namespace ModularMonolith.Common.Domain;

/// <summary>
/// Unit value representing the successful branch of a non-generic <see cref="Result"/> union.
/// </summary>
public readonly record struct Ok;

/// <summary>
/// C# 15 closed discriminated union representing either <see cref="Ok"/> or a domain <see cref="Error"/>.
/// Supports exhaustive <c>switch</c> expressions with zero discard arms and implicit conversion from <see cref="Error"/>.
/// </summary>
public union Result(Ok, Error)
{
    public bool IsSuccess => Value is Ok;

    public bool IsFailure => Value is not Ok;

    public Error Error => Value is Error error ? error : Error.None;

    public static Result Success() => default(Ok);

    public static Result<TValue> Success<TValue>(TValue value)
        where TValue : notnull =>
        value;

    public static Result Failure(Error error) => error;

    public static Result<TValue> Failure<TValue>(Error error)
        where TValue : notnull =>
        error;

    public static Result<TValue> ValidationFailure<TValue>(Error error)
        where TValue : notnull =>
        error;
}

/// <summary>
/// C# 15 closed generic discriminated union representing either <typeparamref name="TValue"/> or <see cref="Error"/>.
/// Compiles to a non-boxing <see cref="System.Runtime.CompilerServices.IUnion"/> value type with exhaustive pattern matching.
/// </summary>
public union Result<TValue>(TValue, Error)
    where TValue : notnull
{
    public bool IsSuccess => Value is TValue;

    public bool IsFailure => Value is not TValue;

    public Error Error => Value is Error error ? error : Error.None;

    public TValue ValueOrThrow => Value is TValue value
        ? value
        : throw new InvalidOperationException("The value of a failure result can't be accessed.");

    public static implicit operator Result(Result<TValue> result) =>
        result switch
        {
            TValue => default(Ok),
            Error error => error
        };
}
