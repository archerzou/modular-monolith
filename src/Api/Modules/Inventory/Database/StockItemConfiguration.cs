using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Database;

internal sealed class StockItemConfiguration : IEntityTypeConfiguration<StockItem>
{
    public void Configure(EntityTypeBuilder<StockItem> builder)
    {
        builder.ToTable("stock_items", table =>
        {
            table.HasCheckConstraint("ck_stock_items_quantity_on_hand", "quantity_on_hand >= 0");
            table.HasCheckConstraint("ck_stock_items_quantity_reserved", "quantity_reserved >= 0");
            table.HasCheckConstraint("ck_stock_items_reorder_threshold", "reorder_threshold >= 0");
        });
        builder.HasKey(s => s.Id);

        builder.Property(s => s.Sku).HasMaxLength(40).IsRequired();
        builder.Property(s => s.ProductName).HasMaxLength(200).IsRequired();
        builder.Ignore(s => s.AvailableQuantity);

        builder.Property<uint>("xmin").IsRowVersion();

        builder.HasIndex(s => s.Sku).IsUnique();
    }
}
