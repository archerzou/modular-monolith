using System.Data.Common;
using System.Security.Claims;
using Dapper;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Npgsql;
using ModularMonolith.Common.Auth;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Users.Domain.Users;

namespace ModularMonolith.Modules.Users.Features.Users;

public sealed record GetUserQuery(Guid UserId);

public sealed record UserResponse(
    Guid Id,
    string Email,
    string FirstName,
    string LastName,
    bool IsActive,
    DateTime CreatedAtUtc,
    IReadOnlyCollection<string> Roles);

internal sealed class GetUserQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<UserResponse>> Handle(GetUserQuery query, CancellationToken cancellationToken = default)
    {
        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        const string sql =
            """
            SELECT
                u.id AS Id,
                u.email AS Email,
                u.first_name AS FirstName,
                u.last_name AS LastName,
                u.is_active AS IsActive,
                u.created_at_utc AS CreatedAtUtc,
                ur.role_name AS RoleName
            FROM users.users u
            LEFT JOIN users.user_roles ur ON ur.user_id = u.id
            WHERE u.id = @UserId
            """;

        IEnumerable<UserRow> rows = await connection.QueryAsync<UserRow>(sql, query);
        UserRow[] materialized = rows.ToArray();

        if (materialized.Length == 0)
        {
            return Result.Failure<UserResponse>(UserErrors.NotFound(query.UserId));
        }

        UserRow first = materialized[0];
        string[] roles = materialized
            .Where(r => !string.IsNullOrWhiteSpace(r.RoleName))
            .Select(r => r.RoleName!)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(r => r, StringComparer.Ordinal)
            .ToArray();

        return new UserResponse(
            first.Id,
            first.Email,
            first.FirstName,
            first.LastName,
            first.IsActive,
            first.CreatedAtUtc,
            roles);
    }

    private sealed class UserRow
    {
        public Guid Id { get; init; }
        public string Email { get; init; } = string.Empty;
        public string FirstName { get; init; } = string.Empty;
        public string LastName { get; init; } = string.Empty;
        public bool IsActive { get; init; }
        public DateTime CreatedAtUtc { get; init; }
        public string? RoleName { get; init; }
    }
}

internal static class GetCurrentUserEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/users/me", async (
            ClaimsPrincipal claims,
            GetUserQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            string? sub = claims.FindFirstValue(CustomClaims.InternalUserId)
                ?? claims.FindFirstValue("sub")
                ?? claims.FindFirstValue(ClaimTypes.NameIdentifier);
            if (!Guid.TryParse(sub, out Guid userId))
            {
                return Results.Unauthorized();
            }

            Result<UserResponse> result = await handler.Handle(new GetUserQuery(userId), cancellationToken);
            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .RequirePermission(Permissions.GetUser)
        .WithTags(Tags.Users);
    }
}
