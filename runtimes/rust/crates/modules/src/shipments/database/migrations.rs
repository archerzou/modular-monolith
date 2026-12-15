use modular_monolith_common::database::apply_module_schema;
use sqlx::PgPool;

/// The schema this module owns; every table it touches lives here.
pub(crate) const SCHEMA: &str = "shipments";

/// The module's single cumulative migration, generated from the .NET EF Core `InitialCreate` by
/// `scripts/SyncRuntimeSchemas.cs`. It is idempotent and records the same `__EFMigrationsHistory` row,
/// so any runtime can start on a database another runtime created.
const SCHEMA_SQL: &str = include_str!("schema.sql");

pub async fn migrate_shipments_schema(pool: &PgPool) -> Result<(), String> {
    apply_module_schema(pool, SCHEMA_SQL)
        .await
        .map_err(|e| format!("Shipments schema migration failed: {e}"))
}
