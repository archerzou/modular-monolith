using System.Security.Claims;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using ModularMonolith.Common.Domain;

namespace ModularMonolith.Common.Auth;

public static class SystemPermissions
{
    public const string Read = "system:read";
    public const string Manage = "system:manage";
}

/// <summary>Permissions resolved for a user are cached per identity; the Users module evicts on role changes.</summary>
public static class PermissionCache
{
    public static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(1);

    public static string Key(string identityId) => $"auth:permissions:{identityId}";

    public static void Evict(IMemoryCache cache, string identityId) => cache.Remove(Key(identityId));
}

internal sealed class PermissionRequirement(string permission) : IAuthorizationRequirement
{
    public string Permission { get; } = permission;
}

internal sealed class LocalPermissionsIdentity : ClaimsIdentity;

internal sealed class PermissionAuthorizationHandler : AuthorizationHandler<PermissionRequirement>
{
    protected override Task HandleRequirementAsync(
        AuthorizationHandlerContext context,
        PermissionRequirement requirement)
    {
        if (context.User.Identity is { IsAuthenticated: true } &&
            context.User.Identities.OfType<LocalPermissionsIdentity>()
                .Any(identity => identity.HasClaim(CustomClaims.Permission, requirement.Permission)))
        {
            context.Succeed(requirement);
        }

        return Task.CompletedTask;
    }
}

internal sealed class PermissionAuthorizationPolicyProvider(IOptions<AuthorizationOptions> options)
    : DefaultAuthorizationPolicyProvider(options)
{
    private readonly AuthorizationOptions _authorizationOptions = options.Value;
    private readonly Lock _sync = new();

    // Policies are pure functions of their name, so the authorization middleware may cache the combined policy
    // per endpoint. The base class only allows that for itself, which rebuilt the policy on every request.
    public override bool AllowsCachingPolicies => true;

    public override async Task<AuthorizationPolicy?> GetPolicyAsync(string policyName)
    {
        AuthorizationPolicy? policy = await base.GetPolicyAsync(policyName);
        if (policy is not null)
        {
            return policy;
        }

        lock (_sync)
        {
            AuthorizationPolicy? existing = _authorizationOptions.GetPolicy(policyName);
            if (existing is not null)
            {
                return existing;
            }

            AuthorizationPolicy permissionPolicy = new AuthorizationPolicyBuilder()
                .AddRequirements(new PermissionRequirement(policyName))
                .Build();

            _authorizationOptions.AddPolicy(policyName, permissionPolicy);
            return permissionPolicy;
        }
    }
}

internal sealed class CustomClaimsTransformation(
    IServiceScopeFactory scopeFactory,
    IMemoryCache memoryCache,
    IOptions<AuthenticationSettings> authSettings) : IClaimsTransformation
{
    private readonly AuthenticationSettings _auth = authSettings.Value;

    public async Task<ClaimsPrincipal> TransformAsync(ClaimsPrincipal principal)
    {
        if (principal.Identity is not { IsAuthenticated: true } ||
            principal.Identities.Any(identity => identity is LocalPermissionsIdentity))
        {
            return principal;
        }

        // External tokens authenticate a subject. The Users module alone supplies permissions and its user ID.
        foreach (ClaimsIdentity identity in principal.Identities)
        {
            foreach (Claim claim in identity.Claims.Where(c =>
                         string.Equals(c.Type, CustomClaims.Permission, StringComparison.OrdinalIgnoreCase) ||
                         string.Equals(c.Type, CustomClaims.InternalUserId, StringComparison.OrdinalIgnoreCase)).ToArray())
            {
                identity.RemoveClaim(claim);
            }
        }

        string? identityId = _auth.IsOidcMode
            ? principal.GetOidcIdentityId(_auth.Oidc)
            : principal.GetIdentityId(_auth.Oidc.IdentityClaimType);
        if (identityId is null)
        {
            return principal;
        }

        string cacheKey = PermissionCache.Key(identityId);

        PermissionsResponse? permissions = memoryCache.Get<PermissionsResponse>(cacheKey);
        if (permissions is null)
        {
            await using AsyncServiceScope scope = scopeFactory.CreateAsyncScope();
            IPermissionService permissionService = scope.ServiceProvider.GetRequiredService<IPermissionService>();

            Result<PermissionsResponse> result = await permissionService.GetUserPermissionsAsync(identityId);

            // Just-In-Time (JIT) local user provisioning for plug-and-play external OIDC Identity Providers
            if (result.IsFailure && _auth.IsOidcMode && _auth.Oidc.AutoProvisionUsers)
            {
                ExternalIdentityInfo? externalIdentity = principal.TryExtractExternalIdentity(_auth.Oidc);
                if (externalIdentity is not null)
                {
                    result = await permissionService.GetOrProvisionExternalUserAsync(externalIdentity);
                }
            }

            if (result is not PermissionsResponse resolvedPermissions)
            {
                return principal;
            }

            permissions = resolvedPermissions;
            memoryCache.Set(cacheKey, permissions, PermissionCache.Lifetime);
        }

        LocalPermissionsIdentity claimsIdentity = new();
        claimsIdentity.AddClaim(new Claim(CustomClaims.InternalUserId, permissions.UserId.ToString()));
        if (!principal.HasClaim(c => c.Type == CustomClaims.Sub && Guid.TryParse(c.Value, out _)))
        {
            claimsIdentity.AddClaim(new Claim(CustomClaims.Sub, permissions.UserId.ToString()));
        }

        foreach (string permission in permissions.Permissions)
        {
            claimsIdentity.AddClaim(new Claim(CustomClaims.Permission, permission));
        }

        principal.AddIdentity(claimsIdentity);
        return principal;
    }
}
