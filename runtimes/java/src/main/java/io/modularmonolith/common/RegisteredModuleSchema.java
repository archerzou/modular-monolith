package io.modularmonolith.common;

public record RegisteredModuleSchema(
        String moduleName,
        String schemaName,
        String dbContext) {
}
