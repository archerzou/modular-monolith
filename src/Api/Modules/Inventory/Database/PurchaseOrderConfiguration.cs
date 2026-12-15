using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Modules.Inventory.Domain.PurchaseOrders;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Database;

internal sealed class PurchaseOrderConfiguration : IEntityTypeConfiguration<PurchaseOrder>
{
    public void Configure(EntityTypeBuilder<PurchaseOrder> builder)
    {
        builder.ToTable("purchase_orders", table =>
        {
            table.HasCheckConstraint("ck_purchase_orders_ordered_quantity", "ordered_quantity BETWEEN 1 AND 1000000");
            table.HasCheckConstraint("ck_purchase_orders_received_quantity", "received_quantity BETWEEN 0 AND ordered_quantity");
            table.HasCheckConstraint("ck_purchase_orders_status", "status IN ('Open', 'PartiallyReceived', 'Received', 'Cancelled')");
        });
        builder.HasKey(p => p.Id);
        builder.Property(p => p.Supplier).HasMaxLength(PurchaseOrder.SupplierMaxLength);
        builder.Property(p => p.Status).HasConversion<string>().HasMaxLength(30);
        builder.Property<uint>("xmin").IsRowVersion();
        builder.HasOne<StockItem>().WithMany().HasForeignKey(p => p.ProductId)
            .HasPrincipalKey(s => s.ProductId).OnDelete(DeleteBehavior.Restrict);
        builder.HasIndex(p => p.CreatedAtUtc);
    }
}
