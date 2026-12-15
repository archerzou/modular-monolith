using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Modules.Inventory.Domain.Reservations;

namespace ModularMonolith.Modules.Inventory.Database;

internal sealed class StockReservationConfiguration : IEntityTypeConfiguration<StockReservation>
{
    public void Configure(EntityTypeBuilder<StockReservation> builder)
    {
        builder.ToTable("stock_reservations", table =>
            table.HasCheckConstraint("ck_stock_reservations_status", "status IN ('Reserved', 'Committed', 'Released', 'Rejected')"));
        builder.HasKey(r => r.Id);

        builder.Property(r => r.OrderNumber).HasMaxLength(40).IsRequired();
        builder.Property(r => r.RecipientName).HasMaxLength(200).IsRequired();
        builder.Property(r => r.ShippingStreet).HasMaxLength(250).IsRequired();
        builder.Property(r => r.ShippingCity).HasMaxLength(100).IsRequired();
        builder.Property(r => r.ShippingCountry).HasMaxLength(100).IsRequired();
        builder.Property(r => r.ShippingPostalCode).HasMaxLength(30).IsRequired();
        builder.Property(r => r.RejectionReason).HasMaxLength(1000);
        builder.Property(r => r.Status)
            .HasConversion<string>()
            .HasMaxLength(30)
            .IsRequired();

        builder.HasMany(r => r.Lines)
            .WithOne()
            .HasForeignKey(l => l.StockReservationId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.Navigation(r => r.Lines).UsePropertyAccessMode(PropertyAccessMode.Field);

        builder.HasIndex(r => r.OrderId).IsUnique();
    }
}
