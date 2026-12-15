using System.Data.Common;
using Dapper;
using Npgsql;
using ModularMonolith.Common.Auth;
using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Users.Features.Users;

public sealed record GetUserPermissionsQuery(string IdentityId);

internal sealed class GetUserPermissionsQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<PermissionsResponse>> Handle(
        GetUserPermissionsQuery query,
        CancellationToken cancellationToken = default)
    {
        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        const string sql =
            """
            SELECT DISTINCT
                u.id AS UserId,
                rp.permission_code AS Permission
            FROM users.users u
            JOIN users.user_roles ur ON ur.user_id = u.id
            JOIN users.role_permissions rp ON rp.role_name = ur.role_name
            WHERE u.identity_id = @IdentityId AND u.is_active = TRUE
            """;

        List<UserPermissionRow> rows = (await connection.QueryAsync<UserPermissionRow>(sql, query)).AsList();

        if (rows.Count == 0)
        {
            return Result.Failure<PermissionsResponse>(
                Error.NotFound("Users.PermissionsNotFound", $"No active permissions found for identity '{query.IdentityId}'."));
        }

        return new PermissionsResponse(
            rows[0].UserId,
            rows.Select(r => r.Permission).ToHashSet(StringComparer.Ordinal));
    }

    private sealed class UserPermissionRow
    {
        public Guid UserId { get; init; }
        public string Permission { get; init; } = string.Empty;
    }
}
