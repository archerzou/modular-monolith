package io.modularmonolith.modules.inventory.database;

import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.ModuleSchemaScript;
import org.springframework.jdbc.core.JdbcTemplate;

public final class InventorySchemaMigration implements ModuleSchemaMigration {
    public static final String SCHEMA = "inventory";

    private final JdbcTemplate jdbc;

    public InventorySchemaMigration(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public String moduleName() {
        return "Inventory";
    }

    @Override
    public String schemaName() {
        return "inventory";
    }

    @Override
    public void migrate() {
        ModuleSchemaScript.apply(jdbc, "db/inventory.sql");
    }
}
