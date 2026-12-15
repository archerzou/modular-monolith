package io.modularmonolith.modules.orders.database;

import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.ModuleSchemaScript;
import org.springframework.jdbc.core.JdbcTemplate;

public final class OrdersSchemaMigration implements ModuleSchemaMigration {
    public static final String SCHEMA = "orders";

    private final JdbcTemplate jdbc;

    public OrdersSchemaMigration(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public String moduleName() {
        return "Orders";
    }

    @Override
    public String schemaName() {
        return "orders";
    }

    @Override
    public void migrate() {
        ModuleSchemaScript.apply(jdbc, "db/orders.sql");
    }
}
