package io.modularmonolith.common.outbox;

import java.util.regex.Pattern;

/** Builds schema-qualified table names for the shared outbox and inbox SQL. */
public final class ModuleSql {
    private static final Pattern IDENTIFIER = Pattern.compile("[a-z_][a-z0-9_]*");

    private ModuleSql() {
    }

    public static String table(String schema, String table) {
        if (!IDENTIFIER.matcher(schema).matches() || !IDENTIFIER.matcher(table).matches()) {
            throw new IllegalArgumentException("Invalid SQL identifier: " + schema + "." + table);
        }
        return schema + "." + table;
    }
}
