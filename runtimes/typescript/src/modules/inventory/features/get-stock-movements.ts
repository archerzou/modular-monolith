import { toIsoUtc } from "../../../common/timestamps.js";
import { type DbQueryExecutor } from "../../../common/database.js";
import { isValidUuid } from "../../../common/kernel.js";
import { Errors, Result } from "../../../common/domain/index.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { INVENTORY_READ_PERMISSION } from "./permissions.js";

export interface GetStockMovementsQuery {
  readonly productId?: string | null;
  readonly limit?: number;
}

export interface StockMovementResponse {
  readonly id: string;
  readonly productId: string;
  readonly sku: string;
  readonly movementType: string;
  readonly quantityDelta: number;
  readonly reference: string;
  readonly occurredAtUtc: string;
}

interface MovementSqlRow extends Record<string, unknown> {
  id: string;
  product_id: string;
  sku: string;
  movement_type: string;
  quantity_delta: number | string;
  reference: string;
  occurred_at_utc: Date | string;
}

export class GetStockMovementsQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetStockMovementsQuery): Promise<Result<readonly StockMovementResponse[]>> {
    const limit = Math.min(200, Math.max(1, Math.trunc(query.limit ?? 50)));
    const productId =
      query.productId && query.productId.trim().length > 0 ? query.productId.trim() : null;
    if (productId !== null && !isValidUuid(productId)) {
      return Result.fail<readonly StockMovementResponse[]>(
        Errors.validation([
          Errors.validationItem("ProductId.Invalid", "productId must be a valid UUID."),
        ]),
      );
    }

    const sql = `
      SELECT
        m.id,
        m.product_id,
        m.sku,
        m.movement_type,
        m.quantity_delta,
        m.reference,
        m.occurred_at_utc
      FROM inventory.stock_movements m
      WHERE ($1::uuid IS NULL OR m.product_id = $1::uuid)
      ORDER BY m.occurred_at_utc DESC, m.sku ASC, m.movement_type ASC
      LIMIT $2
    `;
    const rows = await this.db.query<MovementSqlRow>(sql, [productId, limit]);
    return Result.ok(
      rows.map((m) => ({
        id: m.id,
        productId: m.product_id,
        sku: m.sku,
        movementType: m.movement_type,
        quantityDelta: Number(m.quantity_delta),
        reference: m.reference,
        occurredAtUtc: toIsoUtc(m.occurred_at_utc),
      })),
    );
  }
}

export function registerGetStockMovementsEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getStockMovementsHandler: GetStockMovementsQueryHandler;
  },
): void {
  router.get(
    "/api/inventory/movements",
    requirePermission(INVENTORY_READ_PERMISSION),
    async (c) => {
      const productId = c.req.query("productId") ?? null;
      const limitRaw = c.req.query("limit");
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;

      const result = await deps.getStockMovementsHandler.handle({
        productId,
        limit: Number.isFinite(limit) ? limit : 50,
      });
      if (result.isFailure) {
        return resultProblemResponse(c, result);
      }
      return c.json(result.value, 200);
    },
  );
}
