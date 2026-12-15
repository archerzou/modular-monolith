import { applyModuleSchema } from "../../../common/migration.js";
import { type PgPool } from "../../../common/database.js";
import { ORDERS_SCHEMA_SQL } from "./schema-sql.js";

/** Applies the orders module's one cumulative schema migration. */
export async function migrateOrdersModule(pool: PgPool): Promise<void> {
  await applyModuleSchema(pool, ORDERS_SCHEMA_SQL);
}
