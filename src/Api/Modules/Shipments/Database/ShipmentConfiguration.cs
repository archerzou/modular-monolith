using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Modules.Shipments.Domain.Shipments;

namespace ModularMonolith.Modules.Shipments.Database;

internal sealed class ShipmentConfiguration : IEntityTypeConfiguration<Shipment>
{
    public void Configure(EntityTypeBuilder<Shipment> builder)
    {
        builder.ToTable("shipments", table =>
            table.HasCheckConstraint(
                "ck_shipments_status",
                "status IN ('Pending', 'Picking', 'Packed', 'Dispatched', 'Delivered', 'Cancelled')"));
        builder.HasKey(s => s.Id);

        builder.Property(s => s.ShipmentNumber).HasMaxLength(40).IsRequired();
        builder.Property(s => s.OrderNumber).HasMaxLength(40).IsRequired();
        builder.Property(s => s.RecipientName).HasMaxLength(200).IsRequired();
        builder.Property(s => s.ShippingStreet).HasMaxLength(250).IsRequired();
        builder.Property(s => s.ShippingCity).HasMaxLength(100).IsRequired();
        builder.Property(s => s.ShippingCountry).HasMaxLength(100).IsRequired();
        builder.Property(s => s.ShippingPostalCode).HasMaxLength(30).IsRequired();
        builder.Property(s => s.Carrier).HasMaxLength(80);
        builder.Property(s => s.TrackingCode).HasMaxLength(80);
        builder.Property(s => s.Status)
            .HasConversion<string>()
            .HasMaxLength(30)
            .IsRequired();

        builder.Property<uint>("xmin").IsRowVersion();

        builder.HasMany(s => s.Items)
            .WithOne()
            .HasForeignKey(i => i.ShipmentId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.Navigation(s => s.Items).UsePropertyAccessMode(PropertyAccessMode.Field);

        builder.HasIndex(s => s.ShipmentNumber).IsUnique();
        builder.HasIndex(s => new { s.CustomerId, s.CreatedAtUtc });
        builder.HasIndex(s => s.OrderId).IsUnique();
        builder.HasIndex(s => s.Status);
        builder.HasIndex(s => s.CreatedAtUtc);
    }
}
