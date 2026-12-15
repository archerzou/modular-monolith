import type { PurchaseOrder } from "../domain/index.js";
import type { DbQueryExecutor } from "../../../common/database.js";
import { Result } from "../../../common/domain/index.js";
import { createPagedList, normalizePaging, type PagedList, pagingFromQuery } from "../../../common/kernel.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { INVENTORY_MODIFY_PERMISSION } from "./permissions.js";

export interface GetPurchaseOrdersQuery {
  readonly page?: number;
  readonly pageSize?: number;
}

export type PurchaseOrderResponse = PurchaseOrder & {
  readonly sku: string;
  readonly productName: string;
};

export class GetPurchaseOrdersQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetPurchaseOrdersQuery): Promise<Result<PagedList<PurchaseOrderResponse>>> {
    const { page, pageSize, offset } = normalizePaging(query.page, query.pageSize);
    const countRows = await this.db.query<{ total: number | string }>(
      "SELECT COUNT(*)::int AS total FROM inventory.purchase_orders",
    );
    const totalCount = Number(countRows[0]?.total ?? 0);
    const rows = await this.db.query<PurchaseOrderResponse & Record<string, unknown>>(
      `SELECT p.id, p.product_id AS "productId", s.sku, s.product_name AS "productName", p.supplier,
              p.ordered_quantity AS "orderedQuantity", p.received_quantity AS "receivedQuantity",
              p.status, p.created_at_utc AS "createdAtUtc", p.updated_at_utc AS "updatedAtUtc"
       FROM inventory.purchase_orders p JOIN inventory.stock_items s ON s.product_id = p.product_id
       ORDER BY p.created_at_utc DESC, p.id DESC
       LIMIT $1 OFFSET $2`,
      [pageSize, offset],
    );
    return Result.ok(createPagedList(rows, page, pageSize, totalCount));
  }
}

export function registerGetPurchaseOrdersEndpoint(
  router: Hono<AppHttpEnv>,
  handler: GetPurchaseOrdersQueryHandler,
): void {
  router.get("/api/inventory/purchase-orders", requirePermission(INVENTORY_MODIFY_PERMISSION), async (c) => {
    const result = await handler.handle(pagingFromQuery((name) => c.req.query(name)));
    if (result.isFailure) return resultProblemResponse(c, result);
    return c.json(result.value);
  });
}
