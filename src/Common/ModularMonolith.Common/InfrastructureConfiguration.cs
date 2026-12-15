using System.IdentityModel.Tokens.Jwt;
using Dapper;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Diagnostics;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Tokens;
using Npgsql;
using OpenTelemetry.Logs;
using OpenTelemetry.Metrics;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;
using ModularMonolith.Common.Auth;
using ModularMonolith.Common.Database;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Inbox;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Common.Web;

namespace ModularMonolith.Common;

public sealed class GlobalExceptionHandler(ILogger<GlobalExceptionHandler> logger) : IExceptionHandler
{
    public async ValueTask<bool> TryHandleAsync(
        HttpContext httpContext,
        Exception exception,
        CancellationToken cancellationToken)
    {
        if (exception is BadHttpRequestException { StatusCode: StatusCodes.Status400BadRequest })
        {
            // Unreadable body (malformed JSON, missing body, wrong JSON types): the client's fault, never a 500.
            await ApiResults.Problem(new ValidationError(
                [new Error("Request.InvalidJson", "The request body is missing or is not valid JSON for this endpoint.", ErrorType.Validation)]))
                .ExecuteAsync(httpContext);
            return true;
        }

        if (exception is DbUpdateConcurrencyException
            or PostgresException { SqlState: PostgresErrorCodes.SerializationFailure or PostgresErrorCodes.DeadlockDetected })
        {
            // Two requests changed the same rows at once and PostgreSQL picked a loser. The write side serializes
            // most of these with FOR UPDATE, as the other runtimes do, and answers the rest with a 409.
            logger.LogInformation(
                "Concurrency conflict on {Method} {Path}",
                httpContext.Request.Method,
                httpContext.Request.Path);

            ProblemDetails conflict = new()
            {
                Status = StatusCodes.Status409Conflict,
                Type = "https://tools.ietf.org/html/rfc7231#section-6.5.8",
                Title = "General.ConcurrencyConflict",
                Detail = "The resource was changed by another request. Reload it and try again."
            };

            httpContext.Response.StatusCode = StatusCodes.Status409Conflict;
            await httpContext.Response.WriteAsJsonAsync(conflict, cancellationToken);
            return true;
        }

        logger.LogError(
            exception,
            "Unhandled exception occurred on {Method} {Path}",
            httpContext.Request.Method,
            httpContext.Request.Path);

        ProblemDetails problemDetails = new()
        {
            Status = StatusCodes.Status500InternalServerError,
            Type = "https://datatracker.ietf.org/doc/html/rfc9110#section-15.6.1",
            Title = "Server failure",
            Detail = "An unexpected error occurred while processing your request."
        };

        httpContext.Response.StatusCode = problemDetails.Status.Value;
        await httpContext.Response.WriteAsJsonAsync(problemDetails, cancellationToken);
        return true;
    }
}

public static class InfrastructureConfiguration
{
    public static ILoggingBuilder AddAppOpenTelemetryLogging(
        this ILoggingBuilder logging,
        IConfiguration configuration,
        string serviceName)
    {
        // Without an OTLP endpoint nothing would be exported, so the provider is not registered at all.
        string? otlpEndpoint = configuration["OTEL_EXPORTER_OTLP_ENDPOINT"];
        if (string.IsNullOrWhiteSpace(otlpEndpoint))
        {
            return logging;
        }

        logging.AddOpenTelemetry(options =>
        {
            options.SetResourceBuilder(ResourceBuilder.CreateDefault().AddService(serviceName));
            options.IncludeFormattedMessage = true;
            options.IncludeScopes = true;
            options.ParseStateValues = true;
            options.AddOtlpExporter(exporter => exporter.Endpoint = new Uri(otlpEndpoint));
        });

        return logging;
    }

    public static IServiceCollection AddCommonInfrastructure(
        this IServiceCollection services,
        IConfiguration configuration,
        string serviceName)
    {
        JwtSecurityTokenHandler.DefaultInboundClaimTypeMap.Clear();

        DefaultTypeMap.MatchNamesWithUnderscores = true;

        // Binding failures throw in every environment so GlobalExceptionHandler answers them with one 400 contract.
        services.Configure<Microsoft.AspNetCore.Routing.RouteHandlerOptions>(options => options.ThrowOnBadRequest = true);

        services.TryAddSingleton(TimeProvider.System);
        services.AddMemoryCache();

        services.TryAddSingleton(sp =>
        {
            IConfiguration resolvedConfig = sp.GetRequiredService<IConfiguration>();
            string databaseConnectionString = resolvedConfig.GetConnectionString("Database")
                ?? throw new InvalidOperationException("Connection string 'Database' is not configured.");
            NpgsqlDataSourceBuilder dataSourceBuilder = new(databaseConnectionString);

            // Every connection is returned to the pool in a clean state (transactions end, advisory locks are
            // transaction-scoped and nothing uses SET), so the DISCARD ALL that Npgsql would otherwise prepend to
            // the next command on every pooled open is pure overhead: about 1.5 extra statements per request.
            dataSourceBuilder.ConnectionStringBuilder.NoResetOnClose = true;

            // Prepare frequently used statements on each connection, like pgx, sqlx and pgjdbc do, so PostgreSQL
            // skips parsing and analysis on every call. Plans are left to its default (plan_cache_mode = auto): a
            // prepared statement keeps one cached plan unless plans made for each call's values are estimated to
            // run cheaper, and planning a point read costs more than executing it. No statement relies on a
            // per-call plan, because the list queries put only the filters the caller set into their SQL (see
            // SqlFilters.Where). The cache has to hold every statement a connection keeps using (the order
            // workflow alone runs about 80, each module's outbox and inbox SQL counted once per schema, and every
            // combination of list filters is a statement of its own): a smaller one keeps evicting statements and
            // preparing them again.
            if (dataSourceBuilder.ConnectionStringBuilder.MaxAutoPrepare == 0)
            {
                dataSourceBuilder.ConnectionStringBuilder.MaxAutoPrepare = 256;
            }

            // All six runtimes cap their pool at 64 connections, so they offer PostgreSQL the same concurrency
            // (Npgsql would otherwise allow 100). A connection string that sets its own pool size wins.
            if (!databaseConnectionString.Contains("Pool Size", StringComparison.OrdinalIgnoreCase))
            {
                dataSourceBuilder.ConnectionStringBuilder.MaxPoolSize = 64;
            }

            return dataSourceBuilder.Build();
        });

        services.TryAddSingleton<ModuleSchemaRegistry>();
        services.TryAddSingleton<OutboxSerializerRegistry>();
        services.TryAddSingleton<OutboxActivityTracker>();
        services.TryAddSingleton<OutboxWorkerCount>();
        services.Configure<OutboxOptions>(configuration.GetSection(OutboxOptions.SectionName));

        services.AddEventBus(configuration);

        ConfigureAuthenticationAndAuthorization(services, configuration);

        services.AddHealthChecks();
        services.AddAppRateLimiting(configuration);
        services.AddTrustedProxyForwarding(configuration);

        ConfigureOpenTelemetry(services, configuration, serviceName);

        return services;
    }

    private static void ConfigureAuthenticationAndAuthorization(
        IServiceCollection services,
        IConfiguration configuration)
    {
        services.Configure<AuthenticationSettings>(configuration.GetSection(AuthenticationSettings.SectionName));
        services.Configure<JwtOptions>(configuration.GetSection(JwtOptions.SectionName));

        AuthenticationSettings authSettings = configuration
            .GetSection(AuthenticationSettings.SectionName)
            .Get<AuthenticationSettings>() ?? new AuthenticationSettings();

        if (!authSettings.IsOidcMode && !string.Equals(authSettings.Mode, AuthenticationModes.LocalJwt, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("Authentication:Mode must be LocalJwt or Oidc.");
        }

        if (authSettings.IsOidcMode && string.IsNullOrWhiteSpace(authSettings.Oidc.Audience))
        {
            throw new InvalidOperationException("Authentication:Oidc:Audience is required in OIDC mode.");
        }

        services
            .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
            .AddJwtBearer(options =>
            {
                options.MapInboundClaims = false;

                if (authSettings.IsOidcMode)
                {
                    if (string.IsNullOrWhiteSpace(authSettings.Oidc.Authority))
                    {
                        throw new InvalidOperationException(
                            "Authentication:Oidc:Authority must be configured when Authentication:Mode is 'Oidc'.");
                    }

                    options.Authority = authSettings.Oidc.Authority;
                    options.Audience = authSettings.Oidc.Audience;
                    options.RequireHttpsMetadata = authSettings.Oidc.RequireHttpsMetadata;

                    if (!string.IsNullOrWhiteSpace(authSettings.Oidc.MetadataAddress))
                    {
                        options.MetadataAddress = authSettings.Oidc.MetadataAddress;
                    }

                    options.TokenValidationParameters = new TokenValidationParameters
                    {
                        ValidateAudience = true,
                        ValidAudience = authSettings.Oidc.Audience,
                        ValidateIssuer = true,
                        ValidIssuers = authSettings.Oidc.ValidIssuers.Length > 0
                            ? authSettings.Oidc.ValidIssuers
                            : null,
                        ValidateIssuerSigningKey = true,
                        ValidAlgorithms =
                        [
                            SecurityAlgorithms.RsaSha256,
                            SecurityAlgorithms.RsaSha384,
                            SecurityAlgorithms.RsaSha512,
                            SecurityAlgorithms.RsaSsaPssSha256,
                            SecurityAlgorithms.RsaSsaPssSha384,
                            SecurityAlgorithms.RsaSsaPssSha512,
                            SecurityAlgorithms.EcdsaSha256,
                            SecurityAlgorithms.EcdsaSha384,
                            SecurityAlgorithms.EcdsaSha512
                        ],
                        RequireSignedTokens = true,
                        RequireExpirationTime = true,
                        ValidateLifetime = true,
                        ClockSkew = TimeSpan.FromSeconds(30)
                    };
                }
                else
                {
                    JwtOptions jwtOptions = configuration
                        .GetSection(JwtOptions.SectionName)
                        .Get<JwtOptions>() ?? new JwtOptions();

                    string? envName = configuration["ASPNETCORE_ENVIRONMENT"]
                        ?? configuration["DOTNET_ENVIRONMENT"]
                        ?? Environment.GetEnvironmentVariable("ASPNETCORE_ENVIRONMENT")
                        ?? Environment.GetEnvironmentVariable("DOTNET_ENVIRONMENT");
                    bool isDevelopment = string.Equals(envName, "Development", StringComparison.OrdinalIgnoreCase);

                    byte[] signingKeyBytes = JwtSecretValidator.ValidateLocalJwtSecret(
                        jwtOptions.SecretKey,
                        isDevelopment);

                    options.TokenValidationParameters = new TokenValidationParameters
                    {
                        ValidateIssuer = true,
                        ValidIssuer = jwtOptions.Issuer,
                        ValidateAudience = true,
                        ValidAudience = jwtOptions.Audience,
                        ValidateIssuerSigningKey = true,
                        IssuerSigningKey = new SymmetricSecurityKey(signingKeyBytes),
                        ValidAlgorithms = [SecurityAlgorithms.HmacSha512],
                        RequireSignedTokens = true,
                        RequireExpirationTime = true,
                        ValidateLifetime = true,
                        ClockSkew = TimeSpan.FromSeconds(30)
                    };
                }
            });

        services.AddAuthorization();
        services.AddTransient<IClaimsTransformation, CustomClaimsTransformation>();
        services.AddTransient<IAuthorizationHandler, PermissionAuthorizationHandler>();
        services.AddSingleton<IAuthorizationPolicyProvider, PermissionAuthorizationPolicyProvider>();
    }

    private static void ConfigureOpenTelemetry(
        IServiceCollection services,
        IConfiguration configuration,
        string serviceName)
    {
        // Spans and metrics are only recorded when they can be exported. Without an OTLP endpoint the SDK would
        // still create an activity for every request and SQL command and then drop it, which is pure overhead.
        string? otlpEndpoint = configuration["OTEL_EXPORTER_OTLP_ENDPOINT"];
        if (string.IsNullOrWhiteSpace(otlpEndpoint))
        {
            return;
        }

        services
            .AddOpenTelemetry()
            .ConfigureResource(resource => resource.AddService(serviceName))
            .WithTracing(tracing =>
            {
                tracing
                    .AddAspNetCoreInstrumentation()
                    .AddHttpClientInstrumentation()
                    .AddSource("Npgsql")
                    .AddSource(OutboxTelemetry.ActivitySourceName)
                    .AddSource(EventBusTelemetry.ActivitySourceName)
                    .AddSource(InboxTelemetry.ActivitySourceName)
                    .AddOtlpExporter(exporter => exporter.Endpoint = new Uri(otlpEndpoint));
            })
            .WithMetrics(metrics =>
            {
                metrics
                    .AddAspNetCoreInstrumentation()
                    .AddHttpClientInstrumentation()
                    .AddRuntimeInstrumentation()
                    .AddMeter("Npgsql")
                    .AddMeter(OutboxTelemetry.MeterName)
                    .AddMeter(EventBusTelemetry.MeterName)
                    .AddOtlpExporter(exporter => exporter.Endpoint = new Uri(otlpEndpoint));
            });
    }

    public static IServiceCollection AddModuleDatabase<TDbContext>(
        this IServiceCollection services,
        string moduleName,
        string schemaName)
        where TDbContext : DbContext
    {
        services.AddSingleton(new RegisteredModuleSchema(moduleName, schemaName, typeof(TDbContext)));
        services.AddSingleton<OutboxWakeupSignal<TDbContext>>();
        services.AddSingleton<ModuleOutbox<TDbContext>>();
        services.TryAddScoped<DbSession>();

        // The DbContext only describes the schema: it owns the cumulative InitialCreate migration and the readiness
        // check. Reads and writes are hand-written SQL on the shared NpgsqlDataSource through Dapper and DbSession.
        services.AddDbContext<TDbContext>((sp, options) => options
            .UseNpgsql(
                sp.GetRequiredService<NpgsqlDataSource>(),
                npgsqlOptions => npgsqlOptions.MigrationsHistoryTable(HistoryRepository.DefaultTableName, schemaName))
            .UseSnakeCaseNamingConvention());

        services.AddHostedService<ModuleOutboxProcessor<TDbContext>>();

        services
            .AddHealthChecks()
            .AddDbContextCheck<TDbContext>(
                name: $"schema:{schemaName}",
                tags: ["ready", "database", moduleName.ToLowerInvariant()]);

        return services;
    }

    public static IServiceCollection AddIdempotentIntegrationEventHandler<TIntegrationEvent, THandler, TDbContext>(
        this IServiceCollection services,
        string subscriptionName)
        where TIntegrationEvent : class, IIntegrationEvent
        where THandler : class, IIntegrationEventHandler<TIntegrationEvent>
        where TDbContext : DbContext
    {
        services.AddScoped<THandler>();
        services.AddScoped(sp => new IdempotentIntegrationEventHandler<TIntegrationEvent, THandler, TDbContext>(
            sp.GetRequiredService<THandler>(),
            sp.GetRequiredService<DbSession>(),
            sp.GetServices<RegisteredModuleSchema>().First(m => m.DbContextType == typeof(TDbContext)).SchemaName,
            subscriptionName));
        services.AddSingleton(EventBusSubscription.Create<
            TIntegrationEvent,
            IdempotentIntegrationEventHandler<TIntegrationEvent, THandler, TDbContext>>(subscriptionName));

        return services;
    }
}
