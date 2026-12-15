using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Modules.Shipments.Domain.Shipments;

namespace ModularMonolith.Modules.Shipments.Database;

internal sealed class ShipmentItemConfiguration : IEntityTypeConfiguration<ShipmentItem>
{
    public void Configure(EntityTypeBuilder<ShipmentItem> builder)
    {
        builder.ToTable("shipment_items", table =>
            table.HasCheckConstraint("ck_shipment_items_quantity", "quantity > 0"));
        builder.HasKey(i => i.Id);

        builder.Property(i => i.Sku).HasMaxLength(40).IsRequired();
        builder.Property(i => i.ProductName).HasMaxLength(200).IsRequired();
    }
}
