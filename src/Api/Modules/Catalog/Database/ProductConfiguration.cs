using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Modules.Catalog.Domain.Categories;
using ModularMonolith.Modules.Catalog.Domain.Products;

namespace ModularMonolith.Modules.Catalog.Database;

internal sealed class ProductConfiguration : IEntityTypeConfiguration<Product>
{
    public void Configure(EntityTypeBuilder<Product> builder)
    {
        builder.ToTable("products", table =>
        {
            table.HasCheckConstraint("ck_products_status", "status IN ('Draft', 'Active', 'Discontinued')");
            table.HasCheckConstraint("ck_products_unit_price", "unit_price > 0");
            table.HasCheckConstraint("ck_products_weight_grams", "weight_grams > 0");
        });
        builder.HasKey(p => p.Id);

        builder.Property(p => p.Sku).HasMaxLength(40).IsRequired();
        builder.Property(p => p.Name).HasMaxLength(200).IsRequired();
        builder.Property(p => p.Description).HasMaxLength(2000).IsRequired();
        builder.Property(p => p.UnitPrice).HasPrecision(18, 2);
        builder.Property(p => p.Currency).HasMaxLength(3).IsRequired();
        builder.Property(p => p.Status)
            .HasConversion<string>()
            .HasMaxLength(30)
            .IsRequired();

        builder.HasOne<Category>()
            .WithMany()
            .HasForeignKey(p => p.CategoryId)
            .OnDelete(DeleteBehavior.Restrict);

        builder.HasIndex(p => p.Sku).IsUnique();
        builder.HasIndex(p => new { p.Status, p.CategoryId });
        builder.HasIndex(p => p.CreatedAtUtc);

        // Product search is a substring match on name or SKU.
        builder.HasIndex(p => p.Name, "ix_products_name_trgm").HasDatabaseName("ix_products_name_trgm").HasMethod("gin").HasOperators("gin_trgm_ops");
        builder.HasIndex(p => p.Sku, "ix_products_sku_trgm").HasDatabaseName("ix_products_sku_trgm").HasMethod("gin").HasOperators("gin_trgm_ops");
    }
}
