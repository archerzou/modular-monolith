using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Caching.Memory;
using ModularMonolith.Common;
using ModularMonolith.Common.Auth;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Users.Database;
using ModularMonolith.Modules.Users.Domain.Users;

namespace ModularMonolith.Modules.Users.Features.Users;

public sealed record ChangeUserRoleCommand(Guid UserId, string RoleName);

internal sealed class ChangeUserRoleCommandHandler(
    IMemoryCache memoryCache,
    IValidator<ChangeUserRoleCommand> validator,
    UsersDb db)
{
    public async Task<Result> Handle(ChangeUserRoleCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        Role? role = Role.FromName(command.RoleName.Trim());
        if (role is null)
        {
            return Result.Failure(UserErrors.InvalidRole(command.RoleName));
        }

        return await db.Session.InTransactionAsync(
            async () =>
            {
                User? user = await db.GetForUpdateAsync(command.UserId, cancellationToken);
                if (user is null)
                {
                    return Result.Failure(UserErrors.NotFound(command.UserId));
                }

                user.SetSingleRole(role);
                await db.ReplaceRolesAsync(user, cancellationToken);
                db.Session.AfterCommit(() => PermissionCache.Evict(memoryCache, user.IdentityId));
                return Result.Success();
            },
            cancellationToken);
    }
}

internal sealed class ChangeUserRoleCommandValidator : AbstractValidator<ChangeUserRoleCommand>
{
    public ChangeUserRoleCommandValidator()
    {
        RuleFor(c => c.UserId).NotEmpty();
        RuleFor(c => c.RoleName).NotEmpty().MaximumLength(50);
    }
}

internal static class ChangeUserRoleEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPut("api/users/{id:guid}/role", async (
            Guid id,
            Request request,
            ChangeUserRoleCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(
                new ChangeUserRoleCommand(id, request.RoleName),
                cancellationToken);

            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyUser)
        .WithTags(Tags.Users);
    }

    internal sealed record Request(string RoleName);
}
