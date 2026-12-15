export type RoleName = "Admin" | "CatalogManager" | "WarehouseOperator" | "Customer";

export class Role {
  public static readonly Admin = new Role("Admin");
  public static readonly CatalogManager = new Role("CatalogManager");
  public static readonly WarehouseOperator = new Role("WarehouseOperator");
  public static readonly Customer = new Role("Customer");

  public readonly name: RoleName;

  private constructor(name: RoleName) {
    this.name = name;
  }

  public static fromName(name: string): Role | null {
    switch (name) {
      case "Admin":
        return Role.Admin;
      case "CatalogManager":
        return Role.CatalogManager;
      case "WarehouseOperator":
        return Role.WarehouseOperator;
      case "Customer":
        return Role.Customer;
      default:
        return null;
    }
  }
}
