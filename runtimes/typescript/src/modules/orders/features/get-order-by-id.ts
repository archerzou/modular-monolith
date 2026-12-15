import type { OrderResponse } from "./order-row.js";
import { type DbQueryExecutor } from "../../../common/database.js";
import { isValidUuid } from "../../../common/kernel.js";
import { Result } from "../../../common/domain/index.js";
import { OrderErrors } from "../domain/index.js";
import { mapOrderRow, orderItemsJson, type OrderSqlRow } from "./order-row.js";
export type { OrderItemResponse, OrderResponse } from "./order-row.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { ORDERS_MANAGE_PERMISSION, ORDERS_READ_PERMISSION } from "./permissions.js";

export interface GetOrderByIdQuery {
  readonly orderId: string;
  readonly customerId?: string | null;
}



export class GetOrderByIdQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetOrderByIdQuery): Promise<Result<OrderResponse>> {
    // The order and its lines in one statement: one round trip and one snapshot.
    const sql = `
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
        o.updated_at_utc,
        ${orderItemsJson("o.id")} AS items
      FROM orders.orders o
      WHERE o.id = $1::uuid AND ($2::uuid IS NULL OR o.customer_id = $2::uuid)
    `;
    const rows = await this.db.query<OrderSqlRow>(sql, [query.orderId, query.customerId ?? null]);
    const row = rows[0];
    if (!row) {
      return Result.fail<OrderResponse>(OrderErrors.notFound(query.orderId));
    }

    return Result.ok(mapOrderRow(row));
  }
}

export function registerGetOrderByIdEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getOrderByIdHandler: GetOrderByIdQueryHandler;
  },
): void {
  router.get("/api/orders/:id", requirePermission(ORDERS_READ_PERMISSION), async (c) => {
    const id = c.req.param("id");
    if (!isValidUuid(id)) {
      return c.body(null, 404);
    }

    const principal = c.get("principal");
    if (!principal) return c.body(null, 401);
    const customerId = principal.permissions.has(ORDERS_MANAGE_PERMISSION) ? null : principal.userId;
    const result = await deps.getOrderByIdHandler.handle({ customerId, orderId: id });
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
