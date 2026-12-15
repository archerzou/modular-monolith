namespace ModularMonolith.Modules.Users.Domain.Users;

public sealed class Role
{
    public static readonly Role Admin = new("Admin");
    public static readonly Role CatalogManager = new("CatalogManager");
    public static readonly Role WarehouseOperator = new("WarehouseOperator");
    public static readonly Role Customer = new("Customer");

    private Role()
    {
        Name = string.Empty;
    }

    private Role(string name)
    {
        Name = name;
    }

    public string Name { get; private set; }

    public static Role? FromName(string name) =>
        name switch
        {
            "Admin" => Admin,
            "CatalogManager" => CatalogManager,
            "WarehouseOperator" => WarehouseOperator,
            "Customer" => Customer,
            _ => null
        };
}
