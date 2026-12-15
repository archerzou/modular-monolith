using ModularMonolith.Common.Database;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Users.Domain.Users;

namespace ModularMonolith.Modules.Users.Database;

/// <summary>The users module's write side: hand-written SQL against the <c>users</c> schema on the request's <see cref="DbSession"/>.</summary>
internal sealed class UsersDb(DbSession session, ModuleOutbox<UsersDbContext> outbox)
{
    private const string UserColumns = "id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc";

    public DbSession Session => session;

    public Task<User?> GetByEmailAsync(string email, CancellationToken cancellationToken) =>
        LoadAsync($"SELECT {UserColumns} FROM users.users WHERE email = @value", email, cancellationToken);

    public Task<User?> GetByIdentityIdAsync(string identityId, CancellationToken cancellationToken) =>
        LoadAsync($"SELECT {UserColumns} FROM users.users WHERE identity_id = @value", identityId, cancellationToken);

    public Task<User?> GetForUpdateAsync(Guid userId, CancellationToken cancellationToken) =>
        LoadAsync($"SELECT {UserColumns} FROM users.users WHERE id = @value FOR UPDATE", userId, cancellationToken);

    public async Task<bool> EmailExistsAsync(string email, CancellationToken cancellationToken) =>
        await session.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM users.users WHERE email = @email)",
            new { email },
            cancellationToken);

    public async Task InsertAsync(User user, CancellationToken cancellationToken)
    {
        await session.ExecuteAsync(
            """
            INSERT INTO users.users (id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc)
            VALUES (@Id, @Email, @FirstName, @LastName, @PasswordHash, @IdentityId, @IsActive, @CreatedAtUtc)
            """,
            new { user.Id, user.Email, user.FirstName, user.LastName, user.PasswordHash, user.IdentityId, user.IsActive, user.CreatedAtUtc },
            cancellationToken);

        await InsertRolesAsync(user, cancellationToken);
        await outbox.AddAsync(session, cancellationToken, user);
    }

    public async Task UpdateProfileAsync(User user, CancellationToken cancellationToken)
    {
        await session.ExecuteAsync(
            "UPDATE users.users SET first_name = @FirstName, last_name = @LastName WHERE id = @Id",
            new { user.Id, user.FirstName, user.LastName },
            cancellationToken);

        await outbox.AddAsync(session, cancellationToken, user);
    }

    public async Task ReplaceRolesAsync(User user, CancellationToken cancellationToken)
    {
        await session.ExecuteAsync("DELETE FROM users.user_roles WHERE user_id = @Id", new { user.Id }, cancellationToken);
        await InsertRolesAsync(user, cancellationToken);
    }

    private async Task InsertRolesAsync(User user, CancellationToken cancellationToken) =>
        await session.ExecuteAsync(
            "INSERT INTO users.user_roles (user_id, role_name) SELECT @Id, unnest(@RoleNames)",
            new { user.Id, RoleNames = user.Roles.Select(r => r.Name).ToArray() },
            cancellationToken);

    private async Task<User?> LoadAsync<TKey>(string sql, TKey value, CancellationToken cancellationToken)
    {
        User? user = await session.QuerySingleOrDefaultAsync<User>(sql, new { value }, cancellationToken);
        if (user is null)
        {
            return null;
        }

        List<string> roleNames = await session.QueryAsync<string>(
            "SELECT role_name FROM users.user_roles WHERE user_id = @Id",
            new { user.Id },
            cancellationToken);
        user.RestoreRoles(roleNames.Select(Role.FromName).OfType<Role>());
        return user;
    }
}
