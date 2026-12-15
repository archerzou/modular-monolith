package io.modularmonolith.common;

public interface ModuleSchemaMigration {
    String moduleName();

    String schemaName();

    void migrate();
}
