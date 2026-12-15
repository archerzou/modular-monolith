using Microsoft.EntityFrameworkCore;
using ModularMonolith.Common.Inbox;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Users.Domain.Users;

namespace ModularMonolith.Modules.Users.Database;

public sealed class UsersDbContext(DbContextOptions<UsersDbContext> options) : DbContext(options)
{
    // The aggregates the cumulative InitialCreate migration is built from. Reads and writes are hand-written SQL
    // (see UsersDb and the query handlers); the DbContext only owns the schema and the readiness check.
    internal DbSet<User> Users => Set<User>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema(Schemas.Users);

        modelBuilder.ApplyConfiguration(new OutboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new OutboxMessageConsumerConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConsumerConfiguration());

        modelBuilder.ApplyConfiguration(new PermissionConfiguration());
        modelBuilder.ApplyConfiguration(new RoleConfiguration());
        modelBuilder.ApplyConfiguration(new UserConfiguration());
    }
}
