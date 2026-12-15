import { toIsoUtc } from "../../../common/timestamps.js";
import { type DbQueryExecutor } from "../../../common/database.js";
import { isValidUuid } from "../../../common/kernel.js";
import { Result } from "../../../common/domain/index.js";
import { UserErrors } from "../domain/index.js";
import type { UserFlatSqlRow } from "./user-row.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { USERS_READ_PERMISSION } from "./permissions.js";

export interface GetUserQuery {
  readonly userId: string;
}

export interface UserResponse {
  readonly id: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly isActive: boolean;
  readonly createdAtUtc: string;
  readonly roles: readonly string[];
}

export class GetUserQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetUserQuery): Promise<Result<UserResponse>> {
    const sql = `
      SELECT
        u.id,
        u.email,
        u.first_name,
        u.last_name,
        u.is_active,
        u.created_at_utc,
        ur.role_name
      FROM users.users u
      LEFT JOIN users.user_roles ur ON ur.user_id = u.id
      WHERE u.id = $1::uuid
    `;
    const rows = await this.db.query<UserFlatSqlRow>(sql, [query.userId]);
    const first = rows[0];
    if (!first) {
      return Result.fail<UserResponse>(UserErrors.notFound(query.userId));
    }

    const roles = Array.from(
      new Set(rows.map((r) => r.role_name).filter((r): r is string => Boolean(r && r.trim()))),
    ).sort();

    return Result.ok({
      id: first.id,
      email: first.email,
      firstName: first.first_name,
      lastName: first.last_name,
      isActive: Boolean(first.is_active),
      createdAtUtc: toIsoUtc(first.created_at_utc),
      roles,
    });
  }
}

export function registerGetCurrentUserEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getUserHandler: GetUserQueryHandler;
  },
): void {
  router.get("/api/users/me", requirePermission(USERS_READ_PERMISSION), async (c) => {
    const principal = c.get("principal");
    if (!principal || !isValidUuid(principal.userId)) {
      return c.body(null, 401);
    }

    const result = await deps.getUserHandler.handle({ userId: principal.userId });
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
