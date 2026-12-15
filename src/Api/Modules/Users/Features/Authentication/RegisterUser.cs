using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Options;
using ModularMonolith.Common;
using ModularMonolith.Common.Auth;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Users.Contracts;
using ModularMonolith.Modules.Users.Database;
using ModularMonolith.Modules.Users.Domain.Users;
using ModularMonolith.Modules.Users.Features.Users;
using Npgsql;

namespace ModularMonolith.Modules.Users.Features.Authentication;

public sealed record RegisterUserCommand(
    string Email,
    string Password,
    string FirstName,
    string LastName);

internal sealed class RegisterUserCommandHandler(
    TimeProvider timeProvider,
    IValidator<RegisterUserCommand> validator,
    UsersDb db)
{
    public Task<Result<Guid>> Handle(RegisterUserCommand command, CancellationToken cancellationToken = default) =>
        Handle(command, Role.Customer, cancellationToken);

    /// <summary>Registers with a fixed role; only the development seeder picks a role other than Customer.</summary>
    internal async Task<Result<Guid>> Handle(RegisterUserCommand command, Role role, CancellationToken cancellationToken)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        string normalizedEmail = command.Email.Trim().ToLowerInvariant();
        if (await db.EmailExistsAsync(normalizedEmail, cancellationToken))
        {
            return Result.Failure<Guid>(UserErrors.EmailAlreadyInUse);
        }

        // Argon2id takes tens of milliseconds of CPU: the connection goes back to the pool until the insert.
        await db.Session.ReleaseConnectionAsync();

        string passwordHash = PasswordHasher.Hash(command.Password);
        Result<User> createResult = User.Create(
            normalizedEmail,
            command.FirstName,
            command.LastName,
            passwordHash,
            role,
            timeProvider.GetUtcNow().UtcDateTime);

        if (createResult is not User newUser)
        {
            return createResult.Error;
        }

        try
        {
            await db.Session.InTransactionAsync(() => db.InsertAsync(newUser, cancellationToken), cancellationToken);
        }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            // A concurrent registration took the email between the check above and this insert.
            return Result.Failure<Guid>(UserErrors.EmailAlreadyInUse);
        }

        return newUser.Id;
    }
}

internal sealed class RegisterUserCommandValidator : AbstractValidator<RegisterUserCommand>
{
    public RegisterUserCommandValidator()
    {
        RuleFor(c => c.Email).NotEmpty().MaximumLength(256).EmailAddress();
        RuleFor(c => c.Password).NotEmpty().MinimumLength(8).MaximumLength(128);
        RuleFor(c => c.FirstName).NotEmpty().MaximumLength(100);
        RuleFor(c => c.LastName).NotEmpty().MaximumLength(100);
    }
}

internal static class RegisterUserEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/users/register", async (
            Request request,
            IOptions<AuthenticationSettings> authSettings,
            RegisterUserCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            if (authSettings.Value.IsOidcMode)
            {
                return ApiResults.Problem(Result.Failure(Error.Problem(
                    "Users.LocalAuthDisabled",
                    "Local password registration is disabled when Authentication:Mode is set to 'Oidc'. Authenticate via your configured Identity Provider.")));
            }

            Result<Guid> result = await handler.Handle(
                new RegisterUserCommand(
                    request.Email,
                    request.Password,
                    request.FirstName,
                    request.LastName),
                cancellationToken);

            return result.Match(
                id => Results.Created($"/api/users/{id}", new { userId = id }),
                ApiResults.Problem);
        })
        .AllowAnonymous()
        .RequireRateLimiting(RateLimiting.AuthPolicy)
        .WithTags(Tags.Users);
    }

    internal sealed record Request(string Email, string Password, string FirstName, string LastName);
}

internal sealed class UserRegisteredDomainEventHandler(
    GetUserQueryHandler getUserHandler,
    IEventBus eventBus) : DomainEventHandler<UserRegisteredDomainEvent>
{
    public override async Task Handle(
        UserRegisteredDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        Result<UserResponse> result = await getUserHandler.Handle(
            new GetUserQuery(domainEvent.UserId),
            cancellationToken);

        if (result is not UserResponse userResponse)
        {
            throw new AppException(nameof(GetUserQuery), result.Error);
        }

        await eventBus.PublishAsync(
            new UserRegisteredIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                userResponse.Id,
                userResponse.Email,
                userResponse.FirstName,
                userResponse.LastName),
            cancellationToken);
    }
}
