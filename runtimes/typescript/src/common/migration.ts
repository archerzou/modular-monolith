import type { PgPool } from "./database.js";

export interface ModuleSchemaRegistration {
  readonly moduleName: string;
  readonly schemaName: string;
  readonly dbContext: string;
}

export class ModuleSchemaRegistry {
  private readonly items: ModuleSchemaRegistration[] = [];

  public register(registration: ModuleSchemaRegistration): void {
    if (!this.items.some((i) => i.schemaName === registration.schemaName)) {
      this.items.push(registration);
    }
  }

  public getModules(): readonly ModuleSchemaRegistration[] {
    return [...this.items].sort((a, b) =>
      a.moduleName < b.moduleName ? -1 : a.moduleName > b.moduleName ? 1 : 0,
    );
  }
}

const MIGRATION_LOCK_KEY = "modular-monolith:migrations";

/**
 * Applies a module's one cumulative schema script (generated from the .NET migration by
 * scripts/SyncRuntimeSchemas.cs) in a single transaction. Every statement is idempotent, and a
 * database-wide advisory lock keeps several instances starting together from racing.
 */
export async function applyModuleSchema(pool: PgPool, ddl: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [MIGRATION_LOCK_KEY]);
    await client.query(ddl);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
