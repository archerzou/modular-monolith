import type { DbQueryExecutor } from "../../../common/database.js";
import { Result } from "../../../common/domain/index.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { ORDERS_MANAGE_PERMISSION, ORDERS_READ_PERMISSION } from "./permissions.js";

export interface GetOrdersOverviewQuery {
  readonly customerId?: string | null;
}

export interface OrdersOverviewResponse {
  readonly totalOrders: number;
  readonly pendingStockCount: number;
  readonly confirmedCount: number;
  readonly shippedCount: number;
  readonly deliveredCount: number;
  readonly rejectedOrCancelledCount: number;
  readonly confirmedRevenue: number;
}

interface OverviewSqlRow extends Record<string, unknown> {
  total_orders: number | string;
  pending_stock_count: number | string;
  confirmed_count: number | string;
  shipped_count: number | string;
  delivered_count: number | string;
  rejected_or_cancelled_count: number | string;
  confirmed_revenue: number | string;
}

export class GetOrdersOverviewQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetOrdersOverviewQuery): Promise<Result<OrdersOverviewResponse>> {
    const sql = `
      SELECT
        COUNT(*)::int AS total_orders,
        COUNT(*) FILTER (WHERE status = 'PendingStock')::int AS pending_stock_count,
        COUNT(*) FILTER (WHERE status = 'Confirmed')::int AS confirmed_count,
        COUNT(*) FILTER (WHERE status = 'Shipped')::int AS shipped_count,
        COUNT(*) FILTER (WHERE status = 'Delivered')::int AS delivered_count,
        COUNT(*) FILTER (WHERE status IN ('StockRejected', 'Cancelled'))::int AS rejected_or_cancelled_count,
        COALESCE(SUM(total_amount) FILTER (WHERE status IN ('Confirmed', 'Shipped', 'Delivered')), 0) AS confirmed_revenue
      FROM orders.orders
      WHERE ($1::uuid IS NULL OR customer_id = $1)
    `;
    const rows = await this.db.query<OverviewSqlRow>(sql, [query.customerId ?? null]);
    const r = rows[0];
    return Result.ok({
      totalOrders: Number(r?.total_orders ?? 0),
      pendingStockCount: Number(r?.pending_stock_count ?? 0),
      confirmedCount: Number(r?.confirmed_count ?? 0),
      shippedCount: Number(r?.shipped_count ?? 0),
      deliveredCount: Number(r?.delivered_count ?? 0),
      rejectedOrCancelledCount: Number(r?.rejected_or_cancelled_count ?? 0),
      confirmedRevenue: Number(r?.confirmed_revenue ?? 0),
    });
  }
}

export function registerGetOrdersOverviewEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getOrdersOverviewHandler: GetOrdersOverviewQueryHandler;
  },
): void {
  router.get("/api/orders/overview", requirePermission(ORDERS_READ_PERMISSION), async (c) => {
    const principal = c.get("principal");
    if (!principal) return c.body(null, 401);
    const customerId = principal.permissions.has(ORDERS_MANAGE_PERMISSION) ? null : principal.userId;
    const result = await deps.getOrdersOverviewHandler.handle({ customerId });
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
