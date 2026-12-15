import { createPagedList, isValidUuid, type PagedList } from "../../../common/kernel.js";
import { type DbQueryExecutor } from "../../../common/database.js";
import { Result } from "../../../common/domain/index.js";
import { mapOrderRow, orderItemsJson, type OrderSqlRow } from "./order-row.js";
import type { OrderResponse } from "./get-order-by-id.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { ORDERS_MANAGE_PERMISSION, ORDERS_READ_PERMISSION } from "./permissions.js";

export interface GetOrdersQuery {
  readonly customerId?: string | null;
  readonly status?: string | null;
  readonly page?: number;
  readonly pageSize?: number;
}

export class GetOrdersQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetOrdersQuery): Promise<Result<PagedList<OrderResponse>>> {
    const page = Math.max(1, Math.trunc(query.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.trunc(query.pageSize ?? 25)));
    const offset = (page - 1) * pageSize;

    const customerId =
      query.customerId && query.customerId.trim().length > 0 ? query.customerId.trim() : null;
    const status = query.status && query.status.trim().length > 0 ? query.status.trim() : null;

    // The count, the page and each order's lines in one statement: one round trip and one snapshot. A page
    // past the end still returns the count row, with NULL order columns.
    const sql = `
      SELECT t.total_count, p.*, ${orderItemsJson("p.id")} AS items
      FROM (
        SELECT COUNT(*)::int AS total_count
        FROM orders.orders o
        WHERE ($1::uuid IS NULL OR o.customer_id = $1::uuid)
          AND ($2::varchar IS NULL OR o.status = $2::varchar)
      ) t
      LEFT JOIN (
        SELECT
          o.id,
          o.order_number,
          o.customer_id,
          o.customer_name,
          o.customer_email,
          o.shipping_street,
          o.shipping_city,
          o.shipping_country,
          o.shipping_postal_code,
          o.currency,
          o.total_amount,
          o.status,
          o.carrier,
          o.tracking_code,
          o.rejection_reason,
          o.cancellation_reason,
          o.created_at_utc,
          o.updated_at_utc
        FROM orders.orders o
        WHERE ($1::uuid IS NULL OR o.customer_id = $1::uuid)
          AND ($2::varchar IS NULL OR o.status = $2::varchar)
        ORDER BY o.created_at_utc DESC
        LIMIT $3 OFFSET $4
      ) p ON true
      ORDER BY p.created_at_utc DESC
    `;
    const rows = await this.db.query<OrderSqlRow & { total_count: number }>(sql, [customerId, status, pageSize, offset]);
    const totalCount = Number(rows[0]?.total_count ?? 0);
    const items = rows.filter((r) => r.id !== null).map(mapOrderRow);
    return Result.ok(createPagedList(items, page, pageSize, totalCount));
  }
}

export function registerGetOrdersEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getOrdersHandler: GetOrdersQueryHandler;
  },
): void {
  router.get("/api/orders", requirePermission(ORDERS_READ_PERMISSION), async (c) => {
    const principal = c.get("principal");
    if (!principal || !isValidUuid(principal.userId)) {
      return c.body(null, 401);
    }

    const mineOnlyRaw = (c.req.query("mineOnly") ?? "").trim().toLowerCase();
    const mineOnly = mineOnlyRaw === "true" || mineOnlyRaw === "1";
    const canManageAll = principal.permissions.has(ORDERS_MANAGE_PERMISSION);
    const filterCustomerId = mineOnly || !canManageAll ? principal.userId : null;

    const status = c.req.query("status") ?? null;
    const pageRaw = c.req.query("page");
    const pageSizeRaw = c.req.query("pageSize");
    const page = pageRaw ? Number.parseInt(pageRaw, 10) : 1;
    const pageSize = pageSizeRaw ? Number.parseInt(pageSizeRaw, 10) : 25;

    const result = await deps.getOrdersHandler.handle({
      customerId: filterCustomerId,
      status,
      page: Number.isFinite(page) ? page : 1,
      pageSize: Number.isFinite(pageSize) ? pageSize : 25,
    });

    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
