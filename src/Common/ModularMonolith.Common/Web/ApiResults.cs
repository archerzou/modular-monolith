using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using ModularMonolith.Common.Domain;

namespace ModularMonolith.Common.Web;

public static class ApiResults
{
    public static IResult Problem(Result result) =>
        result switch
        {
            Ok => throw new InvalidOperationException("Cannot convert a successful result into a problem response."),
            Error error => Problem(error)
        };

    public static IResult Problem(Error error)
    {
        if (error == Error.None)
        {
            throw new InvalidOperationException("Cannot convert Error.None into a problem response.");
        }

        return Microsoft.AspNetCore.Http.Results.Problem(
            title: GetTitle(error),
            detail: GetDetail(error),
            type: GetType(error.Type),
            statusCode: GetStatusCode(error.Type),
            extensions: GetErrors(error));

        static string GetTitle(Error err) =>
            err.Type switch
            {
                ErrorType.Validation => err.Code,
                ErrorType.Problem => err.Code,
                ErrorType.NotFound => err.Code,
                ErrorType.Conflict => err.Code,
                _ => "Server failure"
            };

        static string GetDetail(Error err) =>
            err.Type switch
            {
                ErrorType.Validation => err.Description,
                ErrorType.Problem => err.Description,
                ErrorType.NotFound => err.Description,
                ErrorType.Conflict => err.Description,
                _ => "An unexpected error occurred."
            };

        static string GetType(ErrorType errorType) =>
            errorType switch
            {
                ErrorType.Validation => "https://tools.ietf.org/html/rfc7231#section-6.5.1",
                ErrorType.Problem => "https://tools.ietf.org/html/rfc7231#section-6.5.1",
                ErrorType.NotFound => "https://tools.ietf.org/html/rfc7231#section-6.5.4",
                ErrorType.Conflict => "https://tools.ietf.org/html/rfc7231#section-6.5.8",
                _ => "https://tools.ietf.org/html/rfc7231#section-6.6.1"
            };

        static int GetStatusCode(ErrorType errorType) =>
            errorType switch
            {
                ErrorType.Validation => StatusCodes.Status400BadRequest,
                ErrorType.Problem => StatusCodes.Status400BadRequest,
                ErrorType.NotFound => StatusCodes.Status404NotFound,
                ErrorType.Conflict => StatusCodes.Status409Conflict,
                _ => StatusCodes.Status500InternalServerError
            };

        static Dictionary<string, object?>? GetErrors(Error err)
        {
            if (err is not ValidationError validationError)
            {
                return null;
            }

            return new Dictionary<string, object?>
            {
                { "errors", validationError.Errors }
            };
        }
    }
}

public static class ResultExtensions
{
    public static TOut Match<TOut>(
        this Result result,
        Func<TOut> onSuccess,
        Func<Error, TOut> onFailure) =>
        result switch
        {
            Ok => onSuccess(),
            Error error => onFailure(error)
        };

    public static TOut Match<TIn, TOut>(
        this Result<TIn> result,
        Func<TIn, TOut> onSuccess,
        Func<Error, TOut> onFailure)
        where TIn : notnull =>
        result switch
        {
            TIn value => onSuccess(value),
            Error error => onFailure(error)
        };
}

public static class StatusCodeProblems
{
    /// <summary>Unknown routes, non-UUID path ids (404) and unsupported methods (405) answer with ProblemDetails.</summary>
    public static IApplicationBuilder UseRoutingProblemDetails(this IApplicationBuilder app) =>
        app.UseStatusCodePages(async context =>
        {
            HttpContext http = context.HttpContext;
            (string Title, string Type)? problem = http.Response.StatusCode switch
            {
                StatusCodes.Status404NotFound when http.GetEndpoint() is null =>
                    ("General.NotFound", "https://tools.ietf.org/html/rfc7231#section-6.5.4"),
                StatusCodes.Status405MethodNotAllowed =>
                    ("General.MethodNotAllowed", "https://tools.ietf.org/html/rfc7231#section-6.5.5"),
                _ => null
            };
            if (problem is { } p)
            {
                await Microsoft.AspNetCore.Http.Results.Problem(title: p.Title, type: p.Type, statusCode: http.Response.StatusCode)
                    .ExecuteAsync(http);
            }
        });
}
