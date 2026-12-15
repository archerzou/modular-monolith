import { isUniqueViolation, type PgPool, type SchemaTransactionContext, runInSchemaTransaction } from "../../../common/database.js";
import { type OutboxWakeupSignal, insertOutboxMessages } from "../../../common/outbox/outbox.js";
import { Role, User } from "../domain/index.js";
import { USERS_SCHEMA } from "./schema.js";

interface UserDbRow {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  password_hash: string | null;
  identity_id: string;
  is_active: boolean;
  created_at_utc: Date | string;
  role_name: string | null;
}

function hydrateUserFromRows(rows: readonly UserDbRow[]): User | null {
  const first = rows[0];
  return first ? hydrateUser(first, rows.map((r) => r.role_name)) : null;
}

function hydrateUser(row: Omit<UserDbRow, "role_name">, roleNames: readonly (string | null)[]): User {
  const roles: Role[] = [];
  for (const name of roleNames) {
    if (name) {
      const parsed = Role.fromName(name);
      if (parsed && !roles.some((x) => x.name === parsed.name)) {
        roles.push(parsed);
      }
    }
  }
  return User.rehydrate({
    id: row.id,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    passwordHash: row.password_hash,
    identityId: row.identity_id,
    isActive: Boolean(row.is_active),
    createdAtUtc: new Date(row.created_at_utc),
    roles,
  });
}

/** True when `error` is a concurrent registration of the same email winning the unique index. */
export function isEmailConflict(error: unknown): boolean {
  return isUniqueViolation(error, "ix_users_email");
}

const USER_BY_EMAIL_SQL = `SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc, ur.role_name
       FROM users.users u
       LEFT JOIN users.user_roles ur ON ur.user_id = u.id
       WHERE u.email = $1`;

/** The users module database: runs a unit of work inside one `users` schema transaction. */
export class UsersDb {
  public constructor(
    private readonly pool: PgPool,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  public async runInTransaction<T>(work: (tx: UsersTransaction) => Promise<T>): Promise<T> {
    return runInSchemaTransaction(this.pool, USERS_SCHEMA, (tx) => work(new UsersTransaction(tx, this.wakeupSignal)));
  }

  /** The account signing in. One read, so it runs without a transaction. */
  public async findUserByEmail(email: string): Promise<User | null> {
    const res = await this.pool.query<UserDbRow>(USER_BY_EMAIL_SQL, [email]);
    return hydrateUserFromRows(res.rows);
  }
}

/** Reads and writes for one open `users` schema transaction. */
export class UsersTransaction {
  private readonly schemaName = USERS_SCHEMA;

  public constructor(
    private readonly tx: SchemaTransactionContext,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  /**
   * Locks the user row alone, then reads its roles in a second statement, so a caller that waited on the lock
   * sees the roles committed by the transaction it waited for.
   */
  public async getUser(id: string): Promise<User | null> {
    const res = await this.tx.client.query<Omit<UserDbRow, "role_name">>(
      `SELECT id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc
       FROM users.users
       WHERE id = $1::uuid
       FOR UPDATE`,
      [id],
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    const roles = await this.tx.client.query<{ role_name: string }>(
      "SELECT role_name FROM users.user_roles WHERE user_id = $1::uuid",
      [id],
    );
    return hydrateUser(row, roles.rows.map((r) => r.role_name));
  }

  public async getUserByIdentityId(identityId: string): Promise<User | null> {
    const res = await this.tx.client.query<UserDbRow>(
      `SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc, ur.role_name
       FROM users.users u
       LEFT JOIN users.user_roles ur ON ur.user_id = u.id
       WHERE u.identity_id = $1`,
      [identityId],
    );
    return hydrateUserFromRows(res.rows);
  }

  public async getUserByEmail(email: string): Promise<User | null> {
    const res = await this.tx.client.query<UserDbRow>(USER_BY_EMAIL_SQL, [email]);
    return hydrateUserFromRows(res.rows);
  }

  public async userExistsByEmail(email: string): Promise<boolean> {
    const res = await this.tx.client.query(
      "SELECT 1 FROM users.users WHERE email = $1 LIMIT 1",
      [email],
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  }

  public async insertUser(user: User): Promise<void> {
    const activeTx = this.tx;

    await activeTx.client.query(
      `INSERT INTO users.users (id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        user.id,
        user.email,
        user.firstName,
        user.lastName,
        user.passwordHash,
        user.identityId,
        user.isActive,
        user.createdAtUtc,
      ],
    );

    for (const role of user.roles) {
      await activeTx.client.query(
        "INSERT INTO users.user_roles (user_id, role_name) VALUES ($1, $2)",
        [user.id, role.name],
      );
    }

    await insertOutboxMessages(activeTx, this.schemaName, [user], this.wakeupSignal);
  }

  /** Writes only the names and the profile event: a concurrent role change is never overwritten. */
  public async updateProfile(user: User): Promise<void> {
    await this.tx.client.query(
      "UPDATE users.users SET first_name = $2, last_name = $3 WHERE id = $1::uuid",
      [user.id, user.firstName, user.lastName],
    );

    await insertOutboxMessages(this.tx, this.schemaName, [user], this.wakeupSignal);
  }

  /** Rewrites only the user's roles; the user row itself is left untouched. */
  public async replaceRoles(user: User): Promise<void> {
    const activeTx = this.tx;
    await activeTx.client.query("DELETE FROM users.user_roles WHERE user_id = $1::uuid", [user.id]);
    for (const role of user.roles) {
      await activeTx.client.query(
        "INSERT INTO users.user_roles (user_id, role_name) VALUES ($1, $2)",
        [user.id, role.name],
      );
    }
  }
}
