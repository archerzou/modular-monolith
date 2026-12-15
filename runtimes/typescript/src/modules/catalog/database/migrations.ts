import { applyModuleSchema } from "../../../common/migration.js";
import { type PgPool } from "../../../common/database.js";
import { CATALOG_SCHEMA_SQL } from "./schema-sql.js";

/** Applies the catalog module's one cumulative schema migration. */
export async function migrateCatalogModule(pool: PgPool): Promise<void> {
  await applyModuleSchema(pool, CATALOG_SCHEMA_SQL);
}
