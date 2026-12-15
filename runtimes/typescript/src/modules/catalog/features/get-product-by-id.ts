import type { ProductResponse } from "./product-row.js";
import { type DbQueryExecutor } from "../../../common/database.js";
import { isValidUuid } from "../../../common/kernel.js";
import { Result } from "../../../common/domain/index.js";
import { CatalogErrors } from "../domain/index.js";
import { mapProductRow, type ProductSqlRow } from "./product-row.js";
export type { ProductResponse } from "./product-row.js";
import type { Hono } from "hono";
import { type AppHttpEnv, resultProblemResponse } from "../../../common/web/api-results.js";

export interface GetProductByIdQuery {
  readonly productId: string;
}


export class GetProductByIdQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetProductByIdQuery): Promise<Result<ProductResponse>> {
    const sql = `
      SELECT
        p.id,
        p.category_id,
        c.name AS category_name,
        p.sku,
        p.name,
        p.description,
        p.unit_price,
        p.currency,
        p.weight_grams,
        p.status,
        p.created_at_utc,
        p.updated_at_utc
      FROM catalog.products p
      JOIN catalog.categories c ON c.id = p.category_id
      WHERE p.id = $1::uuid
    `;
    const rows = await this.db.query<ProductSqlRow>(sql, [query.productId]);
    const row = rows[0];
    if (!row) {
      return Result.fail<ProductResponse>(CatalogErrors.productNotFound(query.productId));
    }
    return Result.ok(mapProductRow(row));
  }
}

export function registerGetProductByIdEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getProductByIdHandler: GetProductByIdQueryHandler;
  },
): void {
  router.get("/api/catalog/products/:id", async (c) => {
    const id = c.req.param("id");
    if (!isValidUuid(id)) {
      return c.body(null, 404);
    }

    const result = await deps.getProductByIdHandler.handle({ productId: id });
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
