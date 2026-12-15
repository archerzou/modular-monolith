package io.modularmonolith.api;

import java.util.List;

public final class DemoPersonasCatalog {
    public record DemoPersona(
            String label,
            String role,
            String email,
            String password,
            String firstName,
            String lastName,
            String summary) {
    }

    public static final List<DemoPersona> ALL = List.of(
            new DemoPersona(
                    "Platform Admin",
                    "Admin",
                    "admin@example.com",
                    "Demo!Admin123",
                    "Elena",
                    "Vance",
                    "Full access across Users, Catalog, Inventory, Orders, Shipments, and System telemetry."),
            new DemoPersona(
                    "Catalog Manager",
                    "CatalogManager",
                    "catalog@example.com",
                    "Demo!Catalog123",
                    "Marcus",
                    "Chen",
                    "Manages categories, SKUs, pricing, and product lifecycle transitions."),
            new DemoPersona(
                    "Warehouse Operator",
                    "WarehouseOperator",
                    "warehouse@example.com",
                    "Demo!Warehouse123",
                    "Sora",
                    "Takahashi",
                    "Manages warehouse stock, restocks, picking, packing, carrier dispatch, and delivery."),
            new DemoPersona(
                    "B2B Buyer",
                    "Customer",
                    "buyer@example.com",
                    "Demo!Buyer123",
                    "Liam",
                    "O'Connor",
                    "Browses active SKUs, submits purchase orders, and tracks or cancels orders."));

    private DemoPersonasCatalog() {
    }
}
