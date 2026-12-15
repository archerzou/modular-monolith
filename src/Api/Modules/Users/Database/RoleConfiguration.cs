using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Modules.Users.Domain.Users;

namespace ModularMonolith.Modules.Users.Database;

internal sealed class RoleConfiguration : IEntityTypeConfiguration<Role>
{
    public void Configure(EntityTypeBuilder<Role> builder)
    {
        builder.ToTable("roles");
        builder.HasKey(r => r.Name);
        builder.Property(r => r.Name).HasMaxLength(50);

        builder
            .HasMany<User>()
            .WithMany(u => u.Roles)
            .UsingEntity(
                "user_roles",
                u => u.HasOne(typeof(User)).WithMany().HasForeignKey("user_id").HasPrincipalKey(nameof(User.Id)),
                r => r.HasOne(typeof(Role)).WithMany().HasForeignKey("role_name").HasPrincipalKey(nameof(Role.Name)),
                je => je.HasKey("user_id", "role_name"));

        builder
            .HasMany<Permission>()
            .WithMany()
            .UsingEntity(
                "role_permissions",
                p => p.HasOne(typeof(Permission)).WithMany().HasForeignKey("permission_code").HasPrincipalKey(nameof(Permission.Code)),
                r => r.HasOne(typeof(Role)).WithMany().HasForeignKey("role_name").HasPrincipalKey(nameof(Role.Name)),
                je =>
                {
                    je.HasKey("role_name", "permission_code");
                    je.HasData(
                        // Admin has full permissions across all modules
                        Grant(Role.Admin, Permission.GetUser),
                        Grant(Role.Admin, Permission.ModifyUser),
                        Grant(Role.Admin, Permission.ReadCatalog),
                        Grant(Role.Admin, Permission.ModifyCatalog),
                        Grant(Role.Admin, Permission.ReadInventory),
                        Grant(Role.Admin, Permission.ModifyInventory),
                        Grant(Role.Admin, Permission.ReadOrders),
                        Grant(Role.Admin, Permission.CreateOrders),
                        Grant(Role.Admin, Permission.ManageOrders),
                        Grant(Role.Admin, Permission.ReadShipments),
                        Grant(Role.Admin, Permission.ManageShipments),
                        Grant(Role.Admin, Permission.ReadSystem),
                        Grant(Role.Admin, Permission.ManageSystem),
                        // CatalogManager
                        Grant(Role.CatalogManager, Permission.GetUser),
                        Grant(Role.CatalogManager, Permission.ReadCatalog),
                        Grant(Role.CatalogManager, Permission.ModifyCatalog),
                        Grant(Role.CatalogManager, Permission.ReadInventory),
                        Grant(Role.CatalogManager, Permission.ReadOrders),
                        Grant(Role.CatalogManager, Permission.ReadSystem),
                        // WarehouseOperator
                        Grant(Role.WarehouseOperator, Permission.GetUser),
                        Grant(Role.WarehouseOperator, Permission.ReadCatalog),
                        Grant(Role.WarehouseOperator, Permission.ReadInventory),
                        Grant(Role.WarehouseOperator, Permission.ModifyInventory),
                        Grant(Role.WarehouseOperator, Permission.ReadOrders),
                        Grant(Role.WarehouseOperator, Permission.ReadShipments),
                        Grant(Role.WarehouseOperator, Permission.ManageShipments),
                        Grant(Role.WarehouseOperator, Permission.ReadSystem),
                        // Customer
                        Grant(Role.Customer, Permission.GetUser),
                        Grant(Role.Customer, Permission.ReadCatalog),
                        Grant(Role.Customer, Permission.ReadOrders),
                        Grant(Role.Customer, Permission.CreateOrders),
                        Grant(Role.Customer, Permission.ReadShipments));
                });

        builder.HasData(
            Role.Admin,
            Role.CatalogManager,
            Role.WarehouseOperator,
            Role.Customer);
    }

    private static object Grant(Role role, Permission permission) =>
        new
        {
            role_name = role.Name,
            permission_code = permission.Code
        };
}
