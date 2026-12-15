using Microsoft.EntityFrameworkCore;
using ModularMonolith.Common.Inbox;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Shipments.Domain.Shipments;

namespace ModularMonolith.Modules.Shipments.Database;

public sealed class ShipmentsDbContext(DbContextOptions<ShipmentsDbContext> options) : DbContext(options)
{
    // The aggregates the cumulative InitialCreate migration is built from. Reads and writes are hand-written SQL
    // (see ShipmentsDb and the query handlers); the DbContext only owns the schema and the readiness check.
    internal DbSet<Shipment> Shipments => Set<Shipment>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema(Schemas.Shipments);

        modelBuilder.SharedTypeEntity<Dictionary<string, object>>("CancelledOrder", table =>
        {
            table.ToTable("cancelled_orders");
            table.IndexerProperty<Guid>("OrderId").HasColumnName("order_id").ValueGeneratedNever();
            table.HasKey("OrderId");
        });

        modelBuilder.ApplyConfiguration(new OutboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new OutboxMessageConsumerConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConsumerConfiguration());

        modelBuilder.ApplyConfiguration(new ShipmentConfiguration());
        modelBuilder.ApplyConfiguration(new ShipmentItemConfiguration());
    }
}
