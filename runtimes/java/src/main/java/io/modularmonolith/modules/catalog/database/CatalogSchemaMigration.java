package io.modularmonolith.modules.catalog.database;

import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.ModuleSchemaScript;
import org.springframework.jdbc.core.JdbcTemplate;

public final class CatalogSchemaMigration implements ModuleSchemaMigration {
    public static final String SCHEMA = "catalog";

    private final JdbcTemplate jdbc;

    public CatalogSchemaMigration(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public String moduleName() {
        return "Catalog";
    }

    @Override
    public String schemaName() {
        return "catalog";
    }

    @Override
    public void migrate() {
        ModuleSchemaScript.apply(jdbc, "db/catalog.sql");
    }
}
