using ModularMonolith.Common.Auth;
using ModularMonolith.Common.Domain;
using ModularMonolith.Modules.Users.Features.Authentication;
using ModularMonolith.Modules.Users.Features.Users;

namespace ModularMonolith.Modules.Users.Features.Authorization;

internal sealed class PermissionService(
    GetUserPermissionsQueryHandler queryHandler,
    ProvisionExternalUserCommandHandler provisionHandler) : IPermissionService
{
    public async Task<Result<PermissionsResponse>> GetUserPermissionsAsync(
        string identityId,
        CancellationToken cancellationToken = default)
    {
        return await queryHandler.Handle(new GetUserPermissionsQuery(identityId), cancellationToken);
    }

    public async Task<Result<PermissionsResponse>> GetOrProvisionExternalUserAsync(
        ExternalIdentityInfo externalIdentity,
        CancellationToken cancellationToken = default)
    {
        Result<Guid> provisioned = await provisionHandler.Handle(
            new ProvisionExternalUserCommand(
                externalIdentity.IdentityId,
                externalIdentity.Email,
                externalIdentity.FirstName,
                externalIdentity.LastName),
            cancellationToken);

        if (provisioned.IsFailure)
        {
            return Result.Failure<PermissionsResponse>(provisioned.Error);
        }

        return await queryHandler.Handle(
            new GetUserPermissionsQuery(externalIdentity.IdentityId),
            cancellationToken);
    }
}
