import { toIsoUtc } from "../../../common/timestamps.js";
import type { DbQueryExecutor } from "../../../common/database.js";
import { Result } from "../../../common/domain/index.js";
import type { Hono } from "hono";
import { type AppHttpEnv, resultProblemResponse } from "../../../common/web/api-results.js";

export type GetCategoriesQuery = Record<string, never>;

export interface CategoryResponse {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly productCount: number;
  readonly createdAtUtc: string;
}

interface CategoryRow extends Record<string, unknown> {
  id: string;
  slug: string;
  name: string;
  description: string;
  product_count: number | string;
  created_at_utc: Date | string;
}

export class GetCategoriesQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(_query: GetCategoriesQuery): Promise<Result<readonly CategoryResponse[]>> {
    const sql = `
      SELECT
        c.id,
        c.slug,
        c.name,
        c.description,
        COUNT(p.id)::int AS product_count,
        c.created_at_utc
      FROM catalog.categories c
      LEFT JOIN catalog.products p ON p.category_id = c.id
      GROUP BY c.id, c.slug, c.name, c.description, c.created_at_utc
      ORDER BY c.name ASC
    `;
    const rows = await this.db.query<CategoryRow>(sql);
    return Result.ok(
      rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        description: r.description,
        productCount: Number(r.product_count),
        createdAtUtc: toIsoUtc(r.created_at_utc),
      })),
    );
  }
}

export function registerGetCategoriesEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getCategoriesHandler: GetCategoriesQueryHandler;
  },
): void {
  router.get("/api/catalog/categories", async (c) => {
    const result = await deps.getCategoriesHandler.handle({});
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
