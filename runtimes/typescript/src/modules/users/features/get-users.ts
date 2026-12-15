import { toIsoUtc } from "../../../common/timestamps.js";
import type { DbQueryExecutor } from "../../../common/database.js";
import { Result } from "../../../common/domain/index.js";
import { createPagedList, normalizePaging, type PagedList, pagingFromQuery } from "../../../common/kernel.js";
import type { UserFlatSqlRow } from "./user-row.js";
import type { UserResponse } from "./get-user.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { USERS_MODIFY_PERMISSION } from "./permissions.js";

export interface GetUsersQuery {
  readonly page?: number;
  readonly pageSize?: number;
}

export class GetUsersQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetUsersQuery): Promise<Result<PagedList<UserResponse>>> {
    const { page, pageSize, offset } = normalizePaging(query.page, query.pageSize);
    const countRows = await this.db.query<{ total: number | string }>("SELECT COUNT(*)::int AS total FROM users.users");
    const totalCount = Number(countRows[0]?.total ?? 0);
    const sql = `
      SELECT
        u.id,
        u.email,
        u.first_name,
        u.last_name,
        u.is_active,
        u.created_at_utc,
        ur.role_name
      FROM (
        SELECT id, email, first_name, last_name, is_active, created_at_utc
        FROM users.users
        ORDER BY created_at_utc DESC, id DESC
        LIMIT $1 OFFSET $2
      ) u
      LEFT JOIN users.user_roles ur ON ur.user_id = u.id
      ORDER BY u.created_at_utc DESC, u.id DESC
    `;
    const rows = await this.db.query<UserFlatSqlRow>(sql, [pageSize, offset]);
    const grouped = new Map<string, { head: UserFlatSqlRow; roles: Set<string> }>();

    for (const row of rows) {
      let entry = grouped.get(row.id);
      if (!entry) {
        entry = { head: row, roles: new Set<string>() };
        grouped.set(row.id, entry);
      }
      if (row.role_name && row.role_name.trim().length > 0) {
        entry.roles.add(row.role_name);
      }
    }

    const users: UserResponse[] = Array.from(grouped.values()).map(({ head, roles }) => ({
      id: head.id,
      email: head.email,
      firstName: head.first_name,
      lastName: head.last_name,
      isActive: Boolean(head.is_active),
      createdAtUtc: toIsoUtc(head.created_at_utc),
      roles: Array.from(roles).sort(),
    }));

    return Result.ok(createPagedList(users, page, pageSize, totalCount));
  }
}

export function registerGetUsersEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getUsersHandler: GetUsersQueryHandler;
  },
): void {
  router.get("/api/users", requirePermission(USERS_MODIFY_PERMISSION), async (c) => {
    const result = await deps.getUsersHandler.handle(pagingFromQuery((name) => c.req.query(name)));
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
