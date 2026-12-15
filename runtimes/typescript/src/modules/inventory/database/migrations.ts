import { applyModuleSchema } from "../../../common/migration.js";
import { type PgPool } from "../../../common/database.js";
import { INVENTORY_SCHEMA_SQL } from "./schema-sql.js";

/** Applies the inventory module's one cumulative schema migration. */
export async function migrateInventoryModule(pool: PgPool): Promise<void> {
  await applyModuleSchema(pool, INVENTORY_SCHEMA_SQL);
}
