using System.Security.Claims;
using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common.Auth;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Users.Contracts;
using ModularMonolith.Modules.Users.Database;
using ModularMonolith.Modules.Users.Domain.Users;

namespace ModularMonolith.Modules.Users.Features.Users;

public sealed record UpdateUserProfileCommand(Guid UserId, string FirstName, string LastName);

internal sealed class UpdateUserProfileCommandHandler(
    IValidator<UpdateUserProfileCommand> validator,
    UsersDb db)
{
    public async Task<Result> Handle(UpdateUserProfileCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.Session.InTransactionAsync(
            async () =>
            {
                User? user = await db.GetForUpdateAsync(command.UserId, cancellationToken);
                if (user is null)
                {
                    return Result.Failure(UserErrors.NotFound(command.UserId));
                }

                Result result = user.UpdateProfile(command.FirstName, command.LastName);
                if (result.IsFailure || user.DomainEvents.Count == 0)
                {
                    return result;
                }

                await db.UpdateProfileAsync(user, cancellationToken);
                return Result.Success();
            },
            cancellationToken);
    }
}

internal sealed class UpdateUserProfileCommandValidator : AbstractValidator<UpdateUserProfileCommand>
{
    public UpdateUserProfileCommandValidator()
    {
        RuleFor(c => c.UserId).NotEmpty();
        RuleFor(c => c.FirstName).NotEmpty().MaximumLength(100);
        RuleFor(c => c.LastName).NotEmpty().MaximumLength(100);
    }
}

internal static class UpdateUserProfileEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPut("api/users/me/profile", async (
            ClaimsPrincipal claims,
            Request request,
            UpdateUserProfileCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            string? sub = claims.FindFirstValue(CustomClaims.InternalUserId)
                ?? claims.FindFirstValue("sub")
                ?? claims.FindFirstValue(ClaimTypes.NameIdentifier);
            if (!Guid.TryParse(sub, out Guid userId))
            {
                return Results.Unauthorized();
            }

            Result result = await handler.Handle(
                new UpdateUserProfileCommand(userId, request.FirstName, request.LastName),
                cancellationToken);

            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.GetUser)
        .WithTags(Tags.Users);
    }

    internal sealed record Request(string FirstName, string LastName);
}

internal sealed class UserProfileUpdatedDomainEventHandler(IEventBus eventBus)
    : DomainEventHandler<UserProfileUpdatedDomainEvent>
{
    public override async Task Handle(
        UserProfileUpdatedDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        await eventBus.PublishAsync(
            new UserProfileUpdatedIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                domainEvent.UserId,
                domainEvent.Email,
                domainEvent.FirstName,
                domainEvent.LastName),
            cancellationToken);
    }
}
