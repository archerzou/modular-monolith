import { applyModuleSchema } from "../../../common/migration.js";
import { type PgPool } from "../../../common/database.js";
import { SHIPMENTS_SCHEMA_SQL } from "./schema-sql.js";

/** Applies the shipments module's one cumulative schema migration. */
export async function migrateShipmentsModule(pool: PgPool): Promise<void> {
  await applyModuleSchema(pool, SHIPMENTS_SCHEMA_SQL);
}
