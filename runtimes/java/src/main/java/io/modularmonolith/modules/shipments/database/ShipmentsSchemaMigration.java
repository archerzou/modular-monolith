package io.modularmonolith.modules.shipments.database;

import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.ModuleSchemaScript;
import org.springframework.jdbc.core.JdbcTemplate;

public final class ShipmentsSchemaMigration implements ModuleSchemaMigration {
    public static final String SCHEMA = "shipments";

    private final JdbcTemplate jdbc;

    public ShipmentsSchemaMigration(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public String moduleName() {
        return "Shipments";
    }

    @Override
    public String schemaName() {
        return "shipments";
    }

    @Override
    public void migrate() {
        ModuleSchemaScript.apply(jdbc, "db/shipments.sql");
    }
}
