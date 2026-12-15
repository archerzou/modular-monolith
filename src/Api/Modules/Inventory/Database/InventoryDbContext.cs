using Microsoft.EntityFrameworkCore;
using ModularMonolith.Common.Inbox;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Inventory.Domain.PurchaseOrders;
using ModularMonolith.Modules.Inventory.Domain.Reservations;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Database;

public sealed class InventoryDbContext(DbContextOptions<InventoryDbContext> options) : DbContext(options)
{
    // The aggregates the cumulative InitialCreate migration is built from. Reads and writes are hand-written SQL
    // (see InventoryDb and the query handlers); the DbContext only owns the schema and the readiness check.
    internal DbSet<StockItem> StockItems => Set<StockItem>();

    internal DbSet<StockMovement> StockMovements => Set<StockMovement>();

    internal DbSet<StockReservation> StockReservations => Set<StockReservation>();

    internal DbSet<PurchaseOrder> PurchaseOrders => Set<PurchaseOrder>();

    internal DbSet<PurchaseOrderReceipt> PurchaseOrderReceipts => Set<PurchaseOrderReceipt>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema(Schemas.Inventory);
        modelBuilder.SharedTypeEntity<Dictionary<string, object>>("CancelledOrder", table =>
        {
            table.ToTable("cancelled_orders");
            table.IndexerProperty<Guid>("OrderId").HasColumnName("order_id").ValueGeneratedNever();
            table.HasKey("OrderId");
        });

        modelBuilder.SharedTypeEntity<Dictionary<string, object>>("DiscontinuedProduct", table =>
        {
            table.ToTable("discontinued_products");
            table.IndexerProperty<Guid>("ProductId").HasColumnName("product_id").ValueGeneratedNever();
            table.HasKey("ProductId");
        });

        modelBuilder.ApplyConfiguration(new OutboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new OutboxMessageConsumerConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConsumerConfiguration());

        modelBuilder.ApplyConfiguration(new StockItemConfiguration());
        modelBuilder.ApplyConfiguration(new PurchaseOrderConfiguration());
        modelBuilder.ApplyConfiguration(new PurchaseOrderReceiptConfiguration());
        modelBuilder.ApplyConfiguration(new StockMovementConfiguration());
        modelBuilder.ApplyConfiguration(new StockReservationConfiguration());
        modelBuilder.ApplyConfiguration(new StockReservationLineConfiguration());
    }
}
