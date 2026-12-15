using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Database;

internal sealed class StockMovementConfiguration : IEntityTypeConfiguration<StockMovement>
{
    public void Configure(EntityTypeBuilder<StockMovement> builder)
    {
        builder.ToTable("stock_movements", table =>
            table.HasCheckConstraint(
                "ck_stock_movements_movement_type",
                "movement_type IN ('InitialStock', 'Restock', 'Adjustment', 'Reserved', 'Released', 'Dispatched')"));
        builder.HasKey(m => m.Id);

        builder.Property(m => m.Sku).HasMaxLength(40).IsRequired();
        builder.Property(m => m.Reference).HasMaxLength(250).IsRequired();
        builder.Property(m => m.MovementType)
            .HasConversion<string>()
            .HasMaxLength(30)
            .IsRequired();

        builder.HasIndex(m => new { m.ProductId, m.OccurredAtUtc });
        builder.HasIndex(m => m.OccurredAtUtc);
    }
}
