package io.modularmonolith.modules.users.domain.users;

public final class Role {
    public static final Role ADMIN = new Role("Admin");
    public static final Role CATALOG_MANAGER = new Role("CatalogManager");
    public static final Role WAREHOUSE_OPERATOR = new Role("WarehouseOperator");
    public static final Role CUSTOMER = new Role("Customer");

    private final String name;

    private Role(String name) {
        this.name = name;
    }

    public String name() {
        return name;
    }

    public static Role fromName(String name) {
        if (name == null) {
            return null;
        }
        return switch (name.trim()) {
            case "Admin" -> ADMIN;
            case "CatalogManager" -> CATALOG_MANAGER;
            case "WarehouseOperator" -> WAREHOUSE_OPERATOR;
            case "Customer" -> CUSTOMER;
            default -> null;
        };
    }
}
