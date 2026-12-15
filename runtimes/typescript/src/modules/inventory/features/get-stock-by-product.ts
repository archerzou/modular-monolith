import { type DbQueryExecutor } from "../../../common/database.js";
import { isValidUuid } from "../../../common/kernel.js";
import { Result } from "../../../common/domain/index.js";
import { InventoryErrors } from "../domain/index.js";
import { mapStockRow, type StockSqlRow } from "./stock-row.js";
import type { StockItemResponse } from "./get-stock-items.js";
import type { Hono } from "hono";
import { type AppHttpEnv, resultProblemResponse } from "../../../common/web/api-results.js";

export interface GetStockByProductQuery {
  readonly productId: string;
}

export class GetStockByProductQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetStockByProductQuery): Promise<Result<StockItemResponse>> {
    const sql = `
      SELECT
        s.id,
        s.product_id,
        s.sku,
        s.product_name,
        s.quantity_on_hand,
        s.quantity_reserved,
        (s.quantity_on_hand - s.quantity_reserved) AS available_quantity,
        s.reorder_threshold,
        ((s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued) AS is_low_stock,
        s.is_discontinued,
        s.updated_at_utc
      FROM inventory.stock_items s
      WHERE s.product_id = $1::uuid
    `;
    const rows = await this.db.query<StockSqlRow>(sql, [query.productId]);
    const row = rows[0];
    if (!row) {
      return Result.fail<StockItemResponse>(InventoryErrors.stockItemNotFound(query.productId));
    }
    return Result.ok(mapStockRow(row));
  }
}

export function registerGetStockByProductEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getStockByProductHandler: GetStockByProductQueryHandler;
  },
): void {
  router.get("/api/inventory/stock/:productId", async (c) => {
    const productId = c.req.param("productId");
    if (!isValidUuid(productId)) {
      return c.body(null, 404);
    }

    const result = await deps.getStockByProductHandler.handle({ productId });
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
