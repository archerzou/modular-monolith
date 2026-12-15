namespace ModularMonolith.Modules.Users.Domain.Users;

public sealed class Permission
{
    public static readonly Permission GetUser = new("users:read");
    public static readonly Permission ModifyUser = new("users:modify");

    public static readonly Permission ReadCatalog = new("catalog:read");
    public static readonly Permission ModifyCatalog = new("catalog:modify");

    public static readonly Permission ReadInventory = new("inventory:read");
    public static readonly Permission ModifyInventory = new("inventory:modify");

    public static readonly Permission ReadOrders = new("orders:read");
    public static readonly Permission CreateOrders = new("orders:create");
    public static readonly Permission ManageOrders = new("orders:manage");

    public static readonly Permission ReadShipments = new("shipments:read");
    public static readonly Permission ManageShipments = new("shipments:manage");

    public static readonly Permission ReadSystem = new("system:read");
    public static readonly Permission ManageSystem = new("system:manage");

    private Permission()
    {
        Code = string.Empty;
    }

    public Permission(string code)
    {
        Code = code;
    }

    public string Code { get; private set; }
}
