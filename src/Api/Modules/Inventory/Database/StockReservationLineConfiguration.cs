using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Modules.Inventory.Domain.Reservations;

namespace ModularMonolith.Modules.Inventory.Database;

internal sealed class StockReservationLineConfiguration : IEntityTypeConfiguration<StockReservationLine>
{
    public void Configure(EntityTypeBuilder<StockReservationLine> builder)
    {
        builder.ToTable("stock_reservation_lines", table =>
            table.HasCheckConstraint("ck_stock_reservation_lines_quantity", "quantity > 0"));
        builder.HasKey(l => l.Id);

        builder.Property(l => l.Sku).HasMaxLength(40).IsRequired();
        builder.Property(l => l.ProductName).HasMaxLength(200).IsRequired();
    }
}
