using FluentValidation;
using FluentValidation.Results;
using ModularMonolith.Common.Domain;

namespace ModularMonolith.Common;

/// <summary>Rule names of the cross-runtime validation contract: every error code is <c>&lt;Field&gt;.&lt;Rule&gt;</c>.</summary>
public static class ValidationRules
{
    public const string NotEmpty = "NotEmpty";
    public const string MinLength = "MinLength";
    public const string MaxLength = "MaxLength";
    public const string Length = "Length";
    public const string InvalidFormat = "InvalidFormat";
    public const string GreaterThan = "GreaterThan";
    public const string GreaterThanOrEqual = "GreaterThanOrEqual";
    public const string LessThanOrEqual = "LessThanOrEqual";
    public const string OutOfRange = "OutOfRange";
}

public static class ValidatorExtensions
{
    /// <summary>
    /// Runs the validator and returns a <see cref="ValidationError"/> when it fails, or <c>null</c> when the input is valid.
    /// Each field reports only its first failing rule, coded <c>&lt;Field&gt;.&lt;Rule&gt;</c>.
    /// </summary>
    public static async Task<Error?> ValidateToErrorAsync<T>(
        this IValidator<T> validator,
        T instance,
        CancellationToken cancellationToken = default)
    {
        ValidationResult result = await validator.ValidateAsync(instance, cancellationToken);
        if (result.IsValid)
        {
            return null;
        }

        Error[] errors = result.Errors
            .GroupBy(f => f.PropertyName, StringComparer.Ordinal)
            .Select(g => g.First())
            .Select(f => new Error($"{f.PropertyName}.{RuleName(f.ErrorCode)}", f.ErrorMessage, ErrorType.Validation))
            .ToArray();
        return new ValidationError(errors);
    }

    private static string RuleName(string errorCode) => errorCode switch
    {
        "NotEmptyValidator" or "NotNullValidator" => ValidationRules.NotEmpty,
        "MinimumLengthValidator" => ValidationRules.MinLength,
        "MaximumLengthValidator" => ValidationRules.MaxLength,
        "ExactLengthValidator" or "LengthValidator" => ValidationRules.Length,
        "EmailValidator" or "RegularExpressionValidator" => ValidationRules.InvalidFormat,
        "GreaterThanValidator" => ValidationRules.GreaterThan,
        "GreaterThanOrEqualValidator" => ValidationRules.GreaterThanOrEqual,
        "LessThanOrEqualValidator" => ValidationRules.LessThanOrEqual,
        "InclusiveBetweenValidator" => ValidationRules.OutOfRange,
        _ => errorCode
    };
}
