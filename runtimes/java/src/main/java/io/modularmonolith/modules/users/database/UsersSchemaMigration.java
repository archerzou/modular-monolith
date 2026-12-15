package io.modularmonolith.modules.users.database;

import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.ModuleSchemaScript;
import org.springframework.jdbc.core.JdbcTemplate;

public final class UsersSchemaMigration implements ModuleSchemaMigration {
    public static final String SCHEMA = "users";

    private final JdbcTemplate jdbc;

    public UsersSchemaMigration(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public String moduleName() {
        return "Users";
    }

    @Override
    public String schemaName() {
        return "users";
    }

    @Override
    public void migrate() {
        ModuleSchemaScript.apply(jdbc, "db/users.sql");
    }
}
