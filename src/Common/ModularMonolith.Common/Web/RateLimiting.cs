using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ModularMonolith.Common.Web;

public sealed class RateLimitingOptions
{
    public const string SectionName = "RateLimiting";

    /// <summary>Login and register attempts allowed per client IP in each window.</summary>
    public int AuthPermitLimit { get; set; } = 20;

    public int AuthWindowSeconds { get; set; } = 60;
}

public static class RateLimiting
{
    /// <summary>Fixed window per client IP for anonymous credential endpoints (login, register).</summary>
    public const string AuthPolicy = "auth";

    public static IServiceCollection AddAppRateLimiting(this IServiceCollection services, IConfiguration configuration)
    {
        RateLimitingOptions options = configuration.GetSection(RateLimitingOptions.SectionName).Get<RateLimitingOptions>()
            ?? new RateLimitingOptions();

        services.AddRateLimiter(limiter =>
        {
            limiter.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            limiter.OnRejected = async (context, cancellationToken) =>
            {
                ProblemDetails problem = new()
                {
                    Status = StatusCodes.Status429TooManyRequests,
                    Type = "https://datatracker.ietf.org/doc/html/rfc6585#section-4",
                    Title = "Too many requests",
                    Detail = "Too many sign-in attempts. Try again later."
                };
                context.HttpContext.Response.Headers.RetryAfter = options.AuthWindowSeconds.ToString(System.Globalization.CultureInfo.InvariantCulture);
                await context.HttpContext.Response.WriteAsJsonAsync(problem, cancellationToken);
            };
            limiter.AddPolicy(AuthPolicy, httpContext => RateLimitPartition.GetFixedWindowLimiter(
                httpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown",
                _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = Math.Max(1, options.AuthPermitLimit),
                    Window = TimeSpan.FromSeconds(Math.Max(1, options.AuthWindowSeconds)),
                    QueueLimit = 0
                }));
        });

        return services;
    }
}
