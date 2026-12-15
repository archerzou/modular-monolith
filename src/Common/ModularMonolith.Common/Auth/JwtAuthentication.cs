using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;

namespace ModularMonolith.Common.Auth;

public static class AuthenticationModes
{
    public const string LocalJwt = "LocalJwt";
    public const string Oidc = "Oidc";
}

public sealed class AuthenticationSettings
{
    public const string SectionName = "Authentication";

    public string Mode { get; set; } = AuthenticationModes.LocalJwt;

    public OidcOptions Oidc { get; set; } = new();

    public bool IsOidcMode =>
        string.Equals(Mode, AuthenticationModes.Oidc, StringComparison.OrdinalIgnoreCase);
}

public sealed class OidcOptions
{
    public string Authority { get; set; } = string.Empty;

    public string Audience { get; set; } = string.Empty;

    public string? MetadataAddress { get; set; }

    public string[] ValidIssuers { get; set; } = [];

    public bool RequireHttpsMetadata { get; set; } = true;

    public bool AutoProvisionUsers { get; set; } = true;

    public string IdentityClaimType { get; set; } = "sub";

    public string EmailClaimType { get; set; } = "email";

    public string FirstNameClaimType { get; set; } = "given_name";

    public string LastNameClaimType { get; set; } = "family_name";

    public string FullNameClaimType { get; set; } = "name";
}

public sealed class JwtOptions
{
    public const string SectionName = "Jwt";
    public const int MinimumSecretKeyBytes = 64;

    public string Issuer { get; set; } = "modular-monolith-api";

    public string Audience { get; set; } = "modular-monolith-web";

    public string SecretKey { get; set; } = string.Empty;

    public int ExpirationInMinutes { get; set; } = 60;
}

public static class JwtSecretValidator
{
    public static bool IsKnownInsecurePlaceholder(string? secretKey)
    {
        if (string.IsNullOrWhiteSpace(secretKey))
        {
            return true;
        }

        string normalized = secretKey.Trim();
        return normalized.StartsWith("modular-monolith-local-development-jwt-signing-key", StringComparison.OrdinalIgnoreCase)
            || normalized.StartsWith("replace-with-", StringComparison.OrdinalIgnoreCase)
            || normalized.Contains("change-in-production", StringComparison.OrdinalIgnoreCase);
    }

    public static byte[] ValidateLocalJwtSecret(string? secretKey, bool isDevelopment)
    {
        if (string.IsNullOrWhiteSpace(secretKey))
        {
            throw new InvalidOperationException(
                $"Jwt:SecretKey must be configured and at least {JwtOptions.MinimumSecretKeyBytes} bytes long when Authentication:Mode is 'LocalJwt'.");
        }

        if (!isDevelopment && IsKnownInsecurePlaceholder(secretKey))
        {
            throw new InvalidOperationException(
                "Jwt:SecretKey cannot use a development or placeholder secret outside the Development environment.");
        }

        byte[] keyBytes = System.Text.Encoding.UTF8.GetBytes(secretKey);
        if (keyBytes.Length < JwtOptions.MinimumSecretKeyBytes)
        {
            throw new InvalidOperationException(
                $"Jwt:SecretKey must be at least {JwtOptions.MinimumSecretKeyBytes} bytes long for HS512 when Authentication:Mode is 'LocalJwt'.");
        }

        return keyBytes;
    }
}

public static class CustomClaims
{
    public const string Sub = "sub";
    public const string InternalUserId = "uid";
    public const string Permission = "permission";
    public const string Role = ClaimTypes.Role;
}

public static class ClaimsPrincipalExtensions
{
    public static string GetIdentityId(this ClaimsPrincipal? principal, string configuredClaimType = CustomClaims.Sub)
    {
        return FindSubject(principal, configuredClaimType)
            ?? throw new InvalidOperationException("User external identity claim is unavailable.");
    }

    private static string? FindSubject(ClaimsPrincipal? principal, string configuredClaimType) =>
        principal?.FindFirstValue(configuredClaimType)
        ?? principal?.FindFirstValue(CustomClaims.Sub)
        ?? principal?.FindFirstValue("oid")
        ?? principal?.FindFirstValue(ClaimTypes.NameIdentifier);

    internal static string? GetOidcIdentityId(this ClaimsPrincipal? principal, OidcOptions oidc)
    {
        string? issuer = principal?.FindFirstValue("iss");
        string? subject = FindSubject(principal, oidc.IdentityClaimType);
        if (string.IsNullOrWhiteSpace(issuer) || string.IsNullOrWhiteSpace(subject))
        {
            return null;
        }

        byte[] bytes = Encoding.UTF8.GetBytes($"{issuer}\0{subject}");
        return $"oidc:{Convert.ToHexStringLower(SHA256.HashData(bytes))}";
    }

    public static ExternalIdentityInfo? TryExtractExternalIdentity(
        this ClaimsPrincipal? principal,
        OidcOptions oidc)
    {
        string? identityId = principal.GetOidcIdentityId(oidc);
        if (principal is null || identityId is null)
        {
            return null;
        }

        string email = principal.FindFirstValue(oidc.EmailClaimType)
            ?? principal.FindFirstValue("preferred_username")
            ?? principal.FindFirstValue("upn")
            ?? principal.FindFirstValue(ClaimTypes.Email)
            ?? $"{identityId["oidc:".Length..]}@external.idp.local";

        string? firstName = principal.FindFirstValue(oidc.FirstNameClaimType)
            ?? principal.FindFirstValue(ClaimTypes.GivenName);
        string? lastName = principal.FindFirstValue(oidc.LastNameClaimType)
            ?? principal.FindFirstValue(ClaimTypes.Surname);

        if (string.IsNullOrWhiteSpace(firstName))
        {
            string? fullName = principal.FindFirstValue(oidc.FullNameClaimType)
                ?? principal.FindFirstValue(ClaimTypes.Name);

            if (!string.IsNullOrWhiteSpace(fullName))
            {
                string[] parts = fullName.Trim().Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
                firstName = parts[0];
                lastName ??= parts.Length > 1 ? parts[1] : "User";
            }
            else
            {
                firstName = email.Split('@')[0];
                lastName ??= "User";
            }
        }

        return new ExternalIdentityInfo(
            identityId,
            email.Trim().ToLowerInvariant(),
            firstName.Trim(),
            string.IsNullOrWhiteSpace(lastName) ? "User" : lastName.Trim());
    }
}
