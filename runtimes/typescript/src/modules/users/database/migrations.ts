import { applyModuleSchema } from "../../../common/migration.js";
import { type PgPool } from "../../../common/database.js";
import { USERS_SCHEMA_SQL } from "./schema-sql.js";

/** Applies the users module's one cumulative schema migration. */
export async function migrateUsersModule(pool: PgPool): Promise<void> {
  await applyModuleSchema(pool, USERS_SCHEMA_SQL);
}
