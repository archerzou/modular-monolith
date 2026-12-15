using ModularMonolith.Common.Domain;

namespace ModularMonolith.Common.Auth;

public sealed record PermissionsResponse(Guid UserId, HashSet<string> Permissions);

public sealed record ExternalIdentityInfo(
    string IdentityId,
    string Email,
    string FirstName,
    string LastName);

public interface IPermissionService
{
    Task<Result<PermissionsResponse>> GetUserPermissionsAsync(
        string identityId,
        CancellationToken cancellationToken = default);

    Task<Result<PermissionsResponse>> GetOrProvisionExternalUserAsync(
        ExternalIdentityInfo externalIdentity,
        CancellationToken cancellationToken = default);
}
